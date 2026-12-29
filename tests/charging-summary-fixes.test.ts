import { describe, expect, it } from "vitest";
import { getChargingSummary } from "../src/mcp/workflows.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, type MockCall } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";

describe("charging summary kWh minutes and refunds", () => {
  it("counts usageBase only when kWh tiers are minutes", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      feeSession({
        sessionId: "minutes-shape",
        usageBase: 12.4,
        usageTier1: 18,
        usageTier2: 7,
        rateTier1: 0,
        rateTier2: 0,
        totalDue: 6.2,
      }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.total_kwh).toBe(12.4);
    expect(summary.billed_minutes).toBe(25);
    expect(summary.charging_minutes).toBeNull();
    expect(summary.billed_cost).toBe(6.2);
  });

  it("adds tier usage as kWh when a rateTier is greater than 0", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      feeSession({
        sessionId: "energy-tier-shape",
        usageBase: 10,
        usageTier1: 2.5,
        rateTier1: 0.31,
        totalDue: 4.8,
      }),
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.total_kwh).toBe(12.5);
    expect(summary.billed_minutes).toBe(0);
    expect(summary.charging_minutes).toBeNull();
    expect(summary.billed_cost).toBe(4.8);
  });

  it("excludes refunded sessions and fees from billed and net cost", async () => {
    const { runtime } = createTestRuntime(historyHandler([
      feeSession({ sessionId: "paid-1", usageBase: 4, totalDue: 8.4, netDue: 8.4, status: "PAID" }),
      feeSession({
        sessionId: "fee-refund",
        usageBase: 2,
        totalDue: 3.15,
        netDue: 3.15,
        status: "REFUNDED",
      }),
      {
        ...feeSession({ sessionId: "session-refund", usageBase: 1, totalDue: 2.05, netDue: 2.05, status: "PAID" }),
        status: "REFUNDED",
      },
    ]));
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(3);
    expect(summary.total_kwh).toBe(7);
    expect(summary.billed_cost).toBe(8.4);
    expect(summary.net_by_currency).toEqual({ USD: 8.4 });
    expect(summary.refunded_cost).toBe(5.2);
    expect(summary.refunded_by_currency).toEqual({ USD: 5.2 });
  });
});

interface Summary {
  session_count: number;
  total_kwh: number;
  billed_minutes: number;
  charging_minutes: number | null;
  billed_cost: number | null;
  net_by_currency: Record<string, number> | null;
  refunded_cost: number | null;
  refunded_by_currency: Record<string, number> | null;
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
}): Record<string, unknown> {
  return {
    vin: VIN,
    sessionId: input.sessionId,
    fees: [
      {
        feeType: "CHARGING",
        currencyCode: "USD",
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
