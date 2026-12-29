import type { AppConfig } from "./types.js";

export const DEFAULT_FRESH_MAX_AGE_MS = 120_000;
export const DEFAULT_VEHICLE_LIST_TTL_MS = 45_000;
export const DEFAULT_VEHICLE_IDENTITY_TTL_MS = 20 * 60_000;

export interface FreshnessSnapshot {
  fetched_at: string;
  block_timestamps?: Record<string, number | null> | null;
  vehicle_state?: unknown;
  charge_state?: unknown;
  climate_state?: unknown;
}

export function snapshotAgeMs(fetchedAt: string, now: Date): number {
  const fetchedAtMs = Date.parse(fetchedAt);
  if (!Number.isFinite(fetchedAtMs)) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(0, now.getTime() - fetchedAtMs);
}

export function snapshotIsFresh(fetchedAt: string, config: Pick<AppConfig, "freshMaxAgeMs">, now: Date): boolean {
  return snapshotAgeMs(fetchedAt, now) <= config.freshMaxAgeMs;
}

export function teslaTimestampMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value > 1_000_000_000_000 ? value : value * 1000;
}

export function snapshotTelemetryTimestampMs(snapshot: FreshnessSnapshot): number | null {
  const times: number[] = [];
  const push = (value: unknown) => {
    const ms = teslaTimestampMs(value);
    if (ms !== null) {
      times.push(ms);
    }
  };
  if (snapshot.block_timestamps) {
    for (const [name, value] of Object.entries(snapshot.block_timestamps)) {
      if (name === "tpms") {
        continue;
      }
      push(value);
    }
  }
  for (const block of [snapshot.vehicle_state, snapshot.charge_state, snapshot.climate_state]) {
    if (block && typeof block === "object" && !Array.isArray(block)) {
      push((block as { timestamp?: unknown }).timestamp);
    }
  }
  if (times.length === 0) {
    return null;
  }
  return Math.min(...times);
}

export function snapshotDataAgeMs(snapshot: FreshnessSnapshot, now: Date): number {
  const telemetryMs = snapshotTelemetryTimestampMs(snapshot);
  if (telemetryMs !== null) {
    return Math.max(0, now.getTime() - telemetryMs);
  }
  return snapshotAgeMs(snapshot.fetched_at, now);
}

export function snapshotDataIsFresh(
  snapshot: FreshnessSnapshot,
  config: Pick<AppConfig, "freshMaxAgeMs">,
  now: Date,
): boolean {
  return snapshotDataAgeMs(snapshot, now) <= config.freshMaxAgeMs;
}
