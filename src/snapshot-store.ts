import { readJsonFile, writeFileAtomic } from "./atomic-json.js";
import { pollerIntervalMs, snapshotIsStale } from "./poller-schedule.js";
import type { AppConfig, VehicleSummary } from "./types.js";
import { labeledUnitsFromSnapshot, type LabeledUnits } from "./units.js";

type CachedBlockName = "charge_state" | "climate_state" | "gui_settings" | "vehicle_state";

export interface VehicleSnapshot {
  vin: string;
  display_name: string;
  vehicle_state_summary: string;
  fetched_at: string;
  source: "vehicle_data_cached";
  block_timestamps: Record<CachedBlockName, number | null>;
  charge_state: unknown;
  climate_state: unknown;
  gui_settings: unknown;
  vehicle_state: unknown;
  locked: unknown;
  charging_state: unknown;
  error: { code: string; message: string } | null;
}

export interface ServedSnapshot extends VehicleSnapshot {
  age_ms: number;
  stale: boolean;
  cadence_ms: number;
  units: LabeledUnits;
}

const DEFAULT_SNAPSHOT_MAX = 64;

interface SnapshotFileShape {
  snapshots?: VehicleSnapshot[];
}

export class SnapshotStore {
  private readonly snapshots = new Map<string, VehicleSnapshot>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly maxEntries = DEFAULT_SNAPSHOT_MAX,
    private readonly path?: string,
  ) {}

  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    if (!this.path) {
      return;
    }
    const parsed = await readJsonFile<SnapshotFileShape>(this.path);
    if (!parsed.ok || !Array.isArray(parsed.value.snapshots)) {
      return;
    }
    for (const snapshot of parsed.value.snapshots) {
      if (isVehicleSnapshot(snapshot)) {
        this.set(snapshot, false);
      }
    }
  }

  set(snapshot: VehicleSnapshot, persist = true): void {
    const key = snapshot.vin.toUpperCase();
    if (this.snapshots.has(key)) {
      this.snapshots.delete(key);
    }
    this.snapshots.set(key, snapshot);
    while (this.snapshots.size > this.maxEntries) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.snapshots.delete(oldest);
    }
    if (persist) {
      void this.persist();
    }
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async persist(): Promise<void> {
    if (!this.path) {
      return;
    }
    const run = this.writeChain.then(() =>
      writeFileAtomic(this.path!, `${JSON.stringify({ snapshots: this.list() }, null, 2)}\n`),
    );
    this.writeChain = run.catch(() => undefined);
    await run;
  }

  size(): number {
    return this.snapshots.size;
  }

  get(vin: string): VehicleSnapshot | undefined {
    return this.snapshots.get(vin.trim().toUpperCase());
  }

  list(): VehicleSnapshot[] {
    return [...this.snapshots.values()];
  }

  serve(vin: string, config: AppConfig, now = new Date()): ServedSnapshot | undefined {
    const snapshot = this.get(vin);
    if (!snapshot) {
      return undefined;
    }
    return serveSnapshot(snapshot, config, now);
  }

  serveAll(config: AppConfig, now = new Date()): ServedSnapshot[] {
    return this.list().map((snapshot) => serveSnapshot(snapshot, config, now));
  }
}

export function snapshotFromCachedResponse(
  vehicle: VehicleSummary,
  data: unknown,
  fetchedAt: Date,
): VehicleSnapshot {
  const response = extractResponse(data);
  const record = response && typeof response === "object" ? (response as Record<string, unknown>) : {};
  const charge = asRecord(record.charge_state);
  const vehicleState = asRecord(record.vehicle_state);
  return {
    vin: vehicle.vin,
    display_name: vehicle.display_name,
    vehicle_state_summary: vehicle.state,
    fetched_at: fetchedAt.toISOString(),
    source: "vehicle_data_cached",
    block_timestamps: {
      charge_state: blockTimestamp(record.charge_state),
      climate_state: blockTimestamp(record.climate_state),
      gui_settings: blockTimestamp(record.gui_settings),
      vehicle_state: blockTimestamp(record.vehicle_state),
    },
    charge_state: record.charge_state ?? null,
    climate_state: record.climate_state ?? null,
    gui_settings: record.gui_settings ?? null,
    vehicle_state: record.vehicle_state ?? null,
    locked: vehicleState?.locked ?? null,
    charging_state: charge?.charging_state ?? null,
    error: null,
  };
}

export function snapshotFromError(
  vehicle: VehicleSummary,
  fetchedAt: Date,
  code: string,
  message: string,
): VehicleSnapshot {
  return {
    vin: vehicle.vin,
    display_name: vehicle.display_name,
    vehicle_state_summary: vehicle.state,
    fetched_at: fetchedAt.toISOString(),
    source: "vehicle_data_cached",
    block_timestamps: {
      charge_state: null,
      climate_state: null,
      gui_settings: null,
      vehicle_state: null,
    },
    charge_state: null,
    climate_state: null,
    gui_settings: null,
    vehicle_state: null,
    locked: null,
    charging_state: null,
    error: { code, message },
  };
}

export function serveSnapshot(snapshot: VehicleSnapshot, config: AppConfig, now: Date): ServedSnapshot {
  const cadenceMs = pollerIntervalMs(now, config.pollerDayIntervalMs, config.pollerNightIntervalMs);
  const fetchedAtMs = Date.parse(snapshot.fetched_at);
  const ageMs = Number.isFinite(fetchedAtMs) ? Math.max(0, now.getTime() - fetchedAtMs) : Number.POSITIVE_INFINITY;
  return {
    ...snapshot,
    age_ms: ageMs,
    stale: !Number.isFinite(fetchedAtMs) || snapshotIsStale(fetchedAtMs, now.getTime(), cadenceMs),
    cadence_ms: cadenceMs,
    units: labeledUnitsFromSnapshot(snapshot),
  };
}

export function snapshotFingerprint(snapshot: VehicleSnapshot): string {
  return JSON.stringify({
    vin: snapshot.vin,
    charge_state: snapshot.charge_state,
    climate_state: snapshot.climate_state,
    gui_settings: snapshot.gui_settings,
    vehicle_state: snapshot.vehicle_state,
    locked: snapshot.locked,
    charging_state: snapshot.charging_state,
    block_timestamps: snapshot.block_timestamps,
    error: snapshot.error,
  });
}

function extractResponse(data: unknown): unknown {
  if (data && typeof data === "object" && "response" in data) {
    return (data as { response: unknown }).response;
  }
  return data;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isVehicleSnapshot(value: unknown): value is VehicleSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<VehicleSnapshot>;
  return typeof record.vin === "string" && typeof record.fetched_at === "string" && record.source === "vehicle_data_cached";
}

function blockTimestamp(value: unknown): number | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  const timestamp = record.timestamp;
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : null;
}
