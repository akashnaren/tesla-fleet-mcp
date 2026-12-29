import { describe, expect, it } from "vitest";
import { CHARGING_SESSION_MAX_MINUTES, getChargingSummary } from "../src/mcp/workflows.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, type MockCall } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";

describe("charging summary duration flags, cap, and zone-less timestamps", () => {
  it("flags a partial charging_minutes sum when some sessions lack timestamps", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      session({
        sessionId: "with-span",
        chargeStartDateTime: "2026-01-01T00:00:00Z",
        chargeStopDateTime: "2026-01-01T00:20:00Z",
      }),
      session({ sessionId: "no-span" }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.charging_minutes).toBe(20);
    expect(summary.charging_minutes_partial).toBe(true);
    expect(summary.charging_minutes_missing).toBe(1);
    expect(summary.charging_minutes_capped).toBe(0);
  });

  it("caps a session longer than 31 days and reports the cap", async () => {
    expect(CHARGING_SESSION_MAX_MINUTES).toBe(44640);
    const { runtime } = createTestRuntime(historyHandler([
      session({
        sessionId: "too-long",
        chargeStartDateTime: "2026-01-01T00:00:00Z",
        chargeStopDateTime: "2026-03-15T00:00:00Z",
      }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.charging_minutes).toBe(44640);
    expect(summary.charging_minutes_capped).toBe(1);
    expect(summary.charging_minutes_cap).toBe(44640);
    expect(summary.charging_minutes_partial).toBe(false);
  });

  it("reads timestamps with no time zone as UTC", async () => {
    const zoned = createTestRuntime(historyHandler([
      session({
        sessionId: "zoned",
        chargeStartDateTime: "2026-01-01T00:00:00Z",
        chargeStopDateTime: "2026-01-01T01:00:00Z",
      }),
    ]));
    const zoneless = createTestRuntime(historyHandler([
      session({
        sessionId: "zoneless",
        chargeStartDateTime: "2026-01-01T00:00:00",
        chargeStopDateTime: "2026-01-01T01:00:00",
      }),
    ]));
    const zonedSummary = (await getChargingSummary(zoned.runtime, { vin: VIN })) as Summary;
    const zonelessSummary = (await getChargingSummary(zoneless.runtime, { vin: VIN })) as Summary;
    expect(zonedSummary.charging_minutes).toBe(60);
    expect(zonelessSummary.charging_minutes).toBe(60);
  });
});

interface Summary {
  charging_minutes: number | null;
  charging_minutes_partial: boolean;
  charging_minutes_missing: number;
  charging_minutes_capped: number;
  charging_minutes_cap: number;
}

function session(input: {
  sessionId: string;
  chargeStartDateTime?: string;
  chargeStopDateTime?: string;
}): Record<string, unknown> {
  return {
    vin: VIN,
    sessionId: input.sessionId,
    ...(input.chargeStartDateTime ? { chargeStartDateTime: input.chargeStartDateTime } : {}),
    ...(input.chargeStopDateTime ? { chargeStopDateTime: input.chargeStopDateTime } : {}),
    fees: [],
  };
}

function historyHandler(rows: unknown[]): (call: MockCall) => Response {
  return (call) => {
    if (call.url.includes("/dx/charging/history")) {
      return jsonResponse({
        response: { data: rows, totalResults: rows.length },
      });
    }
    return defaultFleetHandler(call);
  };
}
