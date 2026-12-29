import { teslaTimestampMs } from "./freshness.js";
import { logError, logInfo } from "./logger.js";
import { pollerIntervalMs } from "./poller-schedule.js";
import type { Runtime } from "./runtime.js";
import {
  snapshotFingerprint,
  snapshotFromCachedResponse,
  snapshotFromError,
  type ServedSnapshot,
} from "./snapshot-store.js";
import { AppError, type VehicleSummary } from "./types.js";
import { assertSafeWebhookUrl, postSnapshotWebhook } from "./webhook.js";

export class VehiclePoller {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = true;
  private backoffUntil = 0;
  private lastWebhookFingerprint = "";
  private tickChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly runtime: Runtime,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(): void {
    if (!this.runtime.config.pollerEnabled || !this.stopped) {
      return;
    }
    this.stopped = false;
    logInfo("Vehicle poller started; cached reads only, never wake_up");
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.tickChain;
  }

  async tick(): Promise<void> {
    const run = this.tickChain.then(() => this.runTick());
    this.tickChain = run.catch(() => undefined);
    await run;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      void this.tick()
        .catch((error: unknown) => {
          logError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (!this.stopped) {
            this.schedule(this.nextDelayMs());
          }
        });
    }, delayMs);
  }

  private nextDelayMs(): number {
    const now = this.now().getTime();
    const cadence = pollerIntervalMs(
      this.now(),
      this.runtime.config.pollerDayIntervalMs,
      this.runtime.config.pollerNightIntervalMs,
    );
    if (this.backoffUntil > now) {
      return Math.max(cadence, this.backoffUntil - now);
    }
    return cadence;
  }

  private async runTick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      if (this.now().getTime() < this.backoffUntil) {
        return;
      }
      const vehicles = await this.runtime.client.listVehicles();
      const fetchedAt = this.now();
      for (const vehicle of vehicles) {
        const shouldContinue = await this.refreshVehicle(vehicle, fetchedAt);
        if (!shouldContinue) {
          break;
        }
      }
      await this.maybeWebhook();
    } catch (error) {
      this.handleTickError(error);
    } finally {
      this.running = false;
    }
  }

  private async refreshVehicle(vehicle: VehicleSummary, fetchedAt: Date): Promise<boolean> {
    try {
      const data = await this.runtime.client.getCachedVehicleData(vehicle.vin);
      const snapshot = snapshotFromCachedResponse(vehicle, data, fetchedAt);
      if (snapshot.odometer_miles !== null) {
        this.runtime.callLog.rememberOdometer(
          snapshot.vin,
          snapshot.odometer_miles,
          "cached",
          teslaTimestampMs(snapshot.block_timestamps?.vehicle_state),
        );
      }
      this.runtime.snapshots.set(snapshot);
      return true;
    } catch (error) {
      if (isRateLimited(error)) {
        this.applyBackoff(error);
        return false;
      }
      if (error instanceof AppError && (error.code === "cached_data_missing" || error.code === "cached_data_unsupported")) {
        this.runtime.snapshots.set(snapshotFromError(vehicle, fetchedAt, error.code, error.message));
        return true;
      }
      if (isClientError(error)) {
        this.runtime.snapshots.set(
          snapshotFromError(
            vehicle,
            fetchedAt,
            error instanceof AppError ? error.code : "tesla_http_error",
            error instanceof Error ? error.message : String(error),
          ),
        );
        return true;
      }
      throw error;
    }
  }

  private handleTickError(error: unknown): void {
    if (isRateLimited(error)) {
      this.applyBackoff(error);
      return;
    }
    logError(error instanceof Error ? error.message : String(error));
  }

  private applyBackoff(error: unknown): void {
    const retryAfterMs =
      error instanceof AppError && typeof error.details?.retry_after_ms === "number"
        ? error.details.retry_after_ms
        : 60_000;
    this.backoffUntil = this.now().getTime() + Math.max(1_000, retryAfterMs);
    logInfo(`Poller backing off after HTTP 429 for ${retryAfterMs}ms`);
  }

  private async maybeWebhook(): Promise<void> {
    const webhookUrl = this.runtime.config.snapshotWebhookUrl;
    if (!webhookUrl) {
      return;
    }
    const served = filterWebhookSnapshots(
      this.runtime.snapshots.serveAll(this.runtime.config, this.now()),
      this.runtime.config.snapshotWebhookVehicles,
    );
    const fingerprint = served.map((snapshot) => snapshotFingerprint(snapshot)).join("|");
    if (!fingerprint || fingerprint === this.lastWebhookFingerprint) {
      return;
    }
    const url = await assertSafeWebhookUrl(webhookUrl);
    await postSnapshotWebhook(url, webhookPayload(served, this.now()), this.fetchImpl, this.runtime.config.httpTimeoutMs);
    this.lastWebhookFingerprint = fingerprint;
  }
}

export function filterWebhookSnapshots(
  snapshots: ServedSnapshot[],
  filter: string[] | undefined,
): ServedSnapshot[] {
  if (!filter) {
    return snapshots;
  }
  return snapshots.filter((snapshot) =>
    filter.some((entry) => {
      const value = entry.trim();
      return value.toUpperCase() === snapshot.vin.toUpperCase() || value.toLowerCase() === snapshot.display_name.toLowerCase();
    }),
  );
}

function webhookPayload(snapshots: ServedSnapshot[], now: Date): Record<string, unknown> {
  return {
    event: "vehicle_snapshot_changed",
    sent_at: now.toISOString(),
    vehicles: snapshots.map((snapshot) => ({
      vin: snapshot.vin,
      display_name: snapshot.display_name,
      fetched_at: snapshot.fetched_at,
      age_ms: snapshot.age_ms,
      stale: snapshot.stale,
      locked: snapshot.locked,
      charging_state: snapshot.charging_state,
      block_timestamps: snapshot.block_timestamps,
      error: snapshot.error,
    })),
  };
}

function isRateLimited(error: unknown): boolean {
  return error instanceof AppError && error.details?.status === 429;
}

function isClientError(error: unknown): boolean {
  const status = error instanceof AppError ? error.details?.status : undefined;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429;
}
