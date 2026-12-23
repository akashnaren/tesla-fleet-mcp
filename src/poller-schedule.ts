export const POLLER_TIME_ZONE = "America/Los_Angeles";
export const DEFAULT_POLLER_DAY_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_POLLER_NIGHT_INTERVAL_MS = 60 * 60 * 1000;

export function pollerIntervalMs(
  now: Date,
  dayIntervalMs: number,
  nightIntervalMs: number,
): number {
  return isDaytimePacific(now) ? dayIntervalMs : nightIntervalMs;
}

export function isDaytimePacific(now: Date): boolean {
  const hour = pacificHour(now);
  return hour >= 7 && hour < 20;
}

export function pacificHour(now: Date): number {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: POLLER_TIME_ZONE,
    hour: "numeric",
    hourCycle: "h23",
  }).format(now);
  return Number.parseInt(hour, 10);
}

export function snapshotIsStale(fetchedAtMs: number, nowMs: number, intervalMs: number): boolean {
  return nowMs - fetchedAtMs > intervalMs * 2;
}
