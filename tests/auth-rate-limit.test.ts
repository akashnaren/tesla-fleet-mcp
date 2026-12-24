import { describe, expect, it } from "vitest";
import { BoundedFailureLimiter } from "../src/auth-rate-limit.js";

describe("BoundedFailureLimiter", () => {
  it("limits a key after the configured failure count", () => {
    const limiter = new BoundedFailureLimiter(2, 60_000, 8);
    expect(limiter.isLimited("client")).toBe(false);
    limiter.record("client");
    expect(limiter.isLimited("client")).toBe(false);
    limiter.record("client");
    expect(limiter.isLimited("client")).toBe(true);
  });

  it("expires buckets after the window and stays within maxKeys", () => {
    const limiter = new BoundedFailureLimiter(1, 1_000, 2);
    limiter.record("a", 1_000);
    limiter.record("b", 1_000);
    limiter.record("c", 1_000);
    expect(limiter.size()).toBe(2);
    expect(limiter.isLimited("a", 1_000)).toBe(false);
    limiter.record("hot", 1_000);
    limiter.record("hot", 1_100);
    expect(limiter.isLimited("hot", 1_100)).toBe(true);
    expect(limiter.size()).toBeLessThanOrEqual(2);
    expect(limiter.isLimited("hot", 3_000)).toBe(false);
  });

  it("clears all buckets", () => {
    const limiter = new BoundedFailureLimiter(1, 60_000, 4);
    limiter.record("a");
    limiter.clear();
    expect(limiter.size()).toBe(0);
    expect(limiter.isLimited("a")).toBe(false);
  });
});
