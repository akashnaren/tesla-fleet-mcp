import type { AppConfig } from "./types.js";

export const DEFAULT_FRESH_MAX_AGE_MS = 120_000;
export const DEFAULT_VEHICLE_LIST_TTL_MS = 45_000;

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
