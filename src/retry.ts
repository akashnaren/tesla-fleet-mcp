export const GET_RETRY_ATTEMPTS = 3;
export const GET_RETRY_BASE_MS = 200;
export const GET_RETRY_CAP_MS = 2_000;
export const GET_RETRY_AFTER_CAP_MS = 5_000;

const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

export function isTransientHttpStatus(status: number): boolean {
  return TRANSIENT_STATUSES.has(status);
}

export function retryDelayMs(attempt: number, retryAfterMs?: number, random: () => number = Math.random): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    return Math.min(Math.max(0, retryAfterMs), GET_RETRY_AFTER_CAP_MS);
  }
  const exp = Math.min(GET_RETRY_CAP_MS, GET_RETRY_BASE_MS * 2 ** Math.max(0, attempt));
  const jitter = Math.floor(random() * Math.max(1, Math.floor(exp * 0.25)));
  return exp + jitter;
}

export async function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}
