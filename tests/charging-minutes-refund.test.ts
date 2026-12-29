import { describe, expect, it } from "vitest";
import { getChargingSummary } from "../src/mcp/workflows.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, type MockCall } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const OTHER_VIN = "5YJ3E1EA1KF000002";

describe("charging summary billed minutes duration and all-refunded cost", () => {
  it("reports billed tier usage as billed_minutes and session span as charging_minutes", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      feeSession({
        sessionId: "minutes-and-span",
        usageBase: 12.4,
        usageTier1: 18,
        usageTier2: 7,
        rateTier1: 0,
        rateTier2: 0,
        totalDue: 6.2,
        chargeStartDateTime: "2026-01-01T00:00:00Z",
        chargeStopDateTime: "2026-01-01T00:40:00Z",
        unlatchDateTime: "2026-01-01T00:55:00Z",
      }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.total_kwh).toBe(12.4);
    expect(summary.billed_minutes).toBe(25);
    expect(summary.charging_minutes).toBe(40);
    expect(summary.billed_cost).toBe(6.2);
  });

  it("skips missing invalid and negative session spans", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      feeSession({
        sessionId: "valid-span",
        usageBase: 4,
        totalDue: 2,
        chargeStartDateTime: "2026-01-01T01:00:00Z",
        chargeStopDateTime: "2026-01-01T01:15:00Z",
      }),
      feeSession({
        sessionId: "missing-stop",
        usageBase: 3,
        totalDue: 1,
        chargeStartDateTime: "2026-01-01T02:00:00Z",
      }),
      feeSession({
        sessionId: "invalid-start",
        usageBase: 2,
        totalDue: 1,
        chargeStartDateTime: "not-a-timestamp",
        chargeStopDateTime: "2026-01-01T03:10:00Z",
      }),
      feeSession({
        sessionId: "negative-span",
        usageBase: 1,
        totalDue: 1,
        chargeStartDateTime: "2026-01-01T04:20:00Z",
        chargeStopDateTime: "2026-01-01T04:00:00Z",
      }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(4);
    expect(summary.charging_minutes).toBe(15);
    expect(summary.billed_minutes).toBe(0);
  });

  it("returns charging_minutes null when no session has a valid span", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      feeSession({
        sessionId: "no-timestamps",
        usageBase: 12.4,
        usageTier1: 18,
        usageTier2: 7,
        rateTier1: 0,
        rateTier2: 0,
        totalDue: 6.2,
      }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.billed_minutes).toBe(25);
    expect(summary.charging_minutes).toBeNull();
  });

  it("returns billed_cost 0 when every fee is refunded", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      feeSession({
        sessionId: "all-refunded",
        usageBase: 5,
        totalDue: 4.5,
        netDue: 4.5,
        status: "REFUNDED",
      }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(1);
    expect(summary.billed_cost).toBe(0);
    expect(summary.estimated_cost).toBe(0);
    expect(summary.refunded_cost).toBe(4.5);
    expect(summary.billed_by_currency).toBeNull();
  });

  it("keeps billed_cost null for mixed currencies and for sessions with no fees", async () => {
    const mixed = createTestRuntime(historyHandler([
      feeSession({ sessionId: "usd", usageBase: 10, totalDue: 4, currencyCode: "USD" }),
      feeSession({ sessionId: "eur", usageBase: 12, totalDue: 5, currencyCode: "EUR" }),
    ]));
    const mixedSummary = (await getChargingSummary(mixed.runtime, { vin: VIN })) as Summary;
    expect(mixedSummary.billed_cost).toBeNull();
    expect(mixedSummary.estimated_cost).toBeNull();

    const emptyFees = createTestRuntime(historyHandler([
      { vin: VIN, sessionId: "no-fees", fees: [] },
    ]));
    const emptySummary = (await getChargingSummary(emptyFees.runtime, { vin: VIN })) as Summary;
    expect(emptySummary.session_count).toBe(1);
    expect(emptySummary.billed_cost).toBeNull();
  });

  it("does not count a disallowed VIN duration or refund in the summary", async () => {
    const { runtime } = createTestRuntime(
      historyHandler([
        feeSession({
          sessionId: "allowed",
          usageBase: 5,
          totalDue: 2,
          chargeStartDateTime: "2026-01-01T00:00:00Z",
          chargeStopDateTime: "2026-01-01T00:10:00Z",
        }),
        feeSession({
          sessionId: "blocked",
          usageBase: 9,
          usageTier1: 20,
          rateTier1: 0,
          totalDue: 8,
          status: "REFUNDED",
          vin: OTHER_VIN,
          chargeStartDateTime: "2026-01-01T00:00:00Z",
          chargeStopDateTime: "2026-01-01T01:00:00Z",
        }),
      ]),
      { TESLA_ALLOWED_VINS: VIN },
    );
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(5);
    expect(summary.charging_minutes).toBe(10);
    expect(summary.billed_minutes).toBe(0);
    expect(summary.billed_cost).toBe(2);
    expect(summary.refunded_cost).toBe(0);
    expect(summary.total_results).toBe(1);
  });
});

interface Summary {
  session_count: number;
  total_kwh: number;
  billed_minutes: number;
  charging_minutes: number | null;
  billed_cost: number | null;
  estimated_cost: number | null;
  billed_by_currency: Record<string, number> | null;
  refunded_cost: number | null;
  total_results: number | null;
}

function feeSession(input: {
  sessionId: string;
  usageBase: number;
  totalDue: number;
  netDue?: number;
  usageTier1?: number;
  usageTier2?: number;
  rateTier1?: number;
  rateTier2?: number;
  status?: string;
  currencyCode?: string;
  vin?: string;
  chargeStartDateTime?: string;
  chargeStopDateTime?: string;
  unlatchDateTime?: string;
}): Record<string, unknown> {
  return {
    vin: input.vin ?? VIN,
    sessionId: input.sessionId,
    ...(input.chargeStartDateTime ? { chargeStartDateTime: input.chargeStartDateTime } : {}),
    ...(input.chargeStopDateTime ? { chargeStopDateTime: input.chargeStopDateTime } : {}),
    ...(input.unlatchDateTime ? { unlatchDateTime: input.unlatchDateTime } : {}),
    fees: [
      {
        feeType: "CHARGING",
        currencyCode: input.currencyCode ?? "USD",
        uom: "kwh",
        usageBase: input.usageBase,
        usageTier1: input.usageTier1 ?? null,
        usageTier2: input.usageTier2 ?? null,
        usageTier3: null,
        usageTier4: null,
        rateTier1: input.rateTier1 ?? null,
        rateTier2: input.rateTier2 ?? null,
        rateTier3: null,
        rateTier4: null,
        totalDue: input.totalDue,
        netDue: input.netDue ?? input.totalDue,
        status: input.status ?? "PAID",
      },
    ],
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
