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
  const timeoutError = () => new AppError(timeoutCode, timeoutMessage);
  try {
    const response = await raceWithAbort(
      fetchImpl(input, { ...init, signal }),
      controller,
      timeoutError,
    );
    const buffer = await raceWithAbort(response.arrayBuffer(), controller, timeoutError, () => {
      void response.body?.cancel().catch(() => undefined);
    });
    return new Response(buffer.byteLength === 0 ? null : buffer, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw timeoutError();
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  controller: AbortController,
  timeoutError: () => AppError,
  onAbort?: () => void,
): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const onAbortEvent = () => {
        onAbort?.();
        reject(timeoutError());
      };
      if (controller.signal.aborted) {
        onAbortEvent();
        return;
      }
      controller.signal.addEventListener("abort", onAbortEvent, { once: true });
    }),
  ]);
}
