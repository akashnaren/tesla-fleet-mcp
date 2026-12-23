import { AppError } from "./types.js";

export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  timeoutMs: number,
  timeoutCode: string,
  timeoutMessage: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  try {
    return await Promise.race([
      fetchImpl(input, { ...init, signal }),
      new Promise<Response>((_, reject) => {
        const onAbort = () => {
          reject(new AppError(timeoutCode, timeoutMessage));
        };
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new AppError(timeoutCode, timeoutMessage);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
