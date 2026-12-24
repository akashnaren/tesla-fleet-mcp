import { describe, expect, it } from "vitest";
import { GET_RETRY_ATTEMPTS, isTransientHttpStatus, retryDelayMs, sleep } from "../src/retry.js";

describe("GET retry helpers", () => {
  it("retries only transient HTTP statuses", () => {
    expect(GET_RETRY_ATTEMPTS).toBe(3);
    expect(isTransientHttpStatus(429)).toBe(true);
    expect(isTransientHttpStatus(502)).toBe(true);
    expect(isTransientHttpStatus(503)).toBe(true);
    expect(isTransientHttpStatus(504)).toBe(true);
    expect(isTransientHttpStatus(500)).toBe(false);
    expect(isTransientHttpStatus(404)).toBe(false);
    expect(isTransientHttpStatus(408)).toBe(false);
  });

  it("honors Retry-After within the cap and otherwise uses jittered exponential backoff", () => {
    expect(retryDelayMs(0, 250)).toBe(250);
    expect(retryDelayMs(0, 20_000)).toBe(5_000);
    expect(retryDelayMs(0, -10)).toBe(0);
    const delay = retryDelayMs(1, undefined, () => 0);
    expect(delay).toBe(400);
    const jittered = retryDelayMs(0, undefined, () => 0.99);
    expect(jittered).toBeGreaterThanOrEqual(200);
    expect(jittered).toBeLessThanOrEqual(250);
  });

  it("resolves immediately for non-positive sleep durations", async () => {
    const started = Date.now();
    await sleep(0);
    await sleep(-5);
    expect(Date.now() - started).toBeLessThan(50);
  });
});
