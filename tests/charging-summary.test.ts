import { describe, expect, it } from "vitest";
import { getChargingSummary } from "../src/mcp/workflows.js";
import { allowlistFromVehicles, filterAllowlistedData } from "../src/vehicle-allowlist.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const OTHER_VIN = "5YJ3E1EA1KF000002";

describe("get_charging_summary field mapping", () => {
  it("sums kWh fee usage and totalDue from the live charging-history shape", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [fleetHistoryRecord({ sessionId: 11, usageBase: 37.7375, usageTier1: 1.2625, totalDue: 18.49, netDue: 18.49 })],
            totalResults: 1,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(37.7);
    expect(summary.billed_minutes).toBe(1.2625);
    expect(summary.charging_minutes).toBe(30);
    expect(summary.billed_cost).toBe(18.49);
    expect(summary.estimated_cost).toBe(18.49);
    expect(summary.currency).toBe("USD");
    expect(summary.billed_by_currency).toEqual({ USD: 18.49 });
    expect(summary.net_by_currency).toEqual({ USD: 18.49 });
    expect(summary.pages_fetched).toBe(1);
    expect(summary.total_results).toBe(1);
    expect(summary.truncated).toBe(false);
    expect(summary.woke_vehicle).toBe(false);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/vehicle_data") && !call.url.includes("cached"))).toBe(false);
    expect(calls.filter((call) => call.url.includes("/dx/charging/history"))).toHaveLength(1);
  });

  it("does not count parking minutes as kWh or add chargingPackage on top of fee kWh", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [
              {
                ...fleetHistoryRecord({ sessionId: 21, usageBase: 20, totalDue: 6 }),
                chargingPackage: { energyApplied: 99 },
                fees: [
                  chargingFee({ usageBase: 20, totalDue: 6 }),
                  {
                    feeType: "PARKING",
                    currencyCode: "USD",
                    pricingType: "PAYMENT",
                    uom: "min",
                    usageBase: 15,
                    usageTier1: null,
                    totalDue: 3,
                    netDue: 3,
                  },
                ],
              },
              fleetHistoryRecord({
                sessionId: 22,
                usageBase: 10.5,
                totalDue: 4,
                extraFees: [
                  {
                    feeType: "CONGESTION",
                    currencyCode: "USD",
                    uom: "min",
                    usageBase: 8,
                    totalDue: 1,
                  },
                ],
              }),
            ],
            totalResults: 2,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(2);
    expect(summary.total_kwh).toBe(30.5);
    expect(summary.billed_cost).toBe(14);
    expect(summary.currency).toBe("USD");
  });

  it("uses chargingPackage.energyApplied only when fees have no kWh", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [
              {
                vin: VIN,
                sessionId: 31,
                chargingPackage: { energyApplied: 12.5 },
                fees: [{ feeType: "PARKING", currencyCode: "USD", uom: "min", usageBase: 4, totalDue: 1 }],
              },
            ],
            totalResults: 1,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.total_kwh).toBe(12.5);
    expect(summary.billed_cost).toBe(1);
  });

  it("keeps mixed currencies separate instead of adding them", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [
              fleetHistoryRecord({ sessionId: 41, usageBase: 10, totalDue: 4, currencyCode: "USD" }),
              fleetHistoryRecord({ sessionId: 42, usageBase: 12, totalDue: 5, currencyCode: "EUR" }),
            ],
            totalResults: 2,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.total_kwh).toBe(22);
    expect(summary.billed_cost).toBeNull();
    expect(summary.estimated_cost).toBeNull();
    expect(summary.currency).toBeNull();
    expect(summary.billed_by_currency).toEqual({ USD: 4, EUR: 5 });
  });

  it("pages all 161 charging-history rows without duplicate pages", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        const url = new URL(call.url);
        const pageNo = Number(url.searchParams.get("pageNo") ?? "0");
        const pageSize = Number(url.searchParams.get("pageSize") ?? "0");
        expect(pageNo).toBeGreaterThanOrEqual(1);
        expect(pageSize).toBe(50);
        expect(url.searchParams.get("vin")).toBe(VIN);
        const start = (pageNo - 1) * 50;
        const count = Math.max(0, Math.min(50, 161 - start));
        return jsonResponse({
          response: {
            data: Array.from({ length: count }, (_, index) =>
              fleetHistoryRecord({
                sessionId: start + index + 1,
                usageBase: 1,
                totalDue: 0.1,
              }),
            ),
            totalResults: 161,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    const historyCalls = calls.filter((call) => call.url.includes("/dx/charging/history"));
    const pageNos = historyCalls.map((call) => Number(new URL(call.url).searchParams.get("pageNo")));
    expect(summary.session_count).toBe(161);
    expect(summary.total_kwh).toBe(161);
    expect(summary.billed_cost).toBe(16.1);
    expect(summary.pages_fetched).toBe(4);
    expect(summary.total_results).toBe(161);
    expect(summary.truncated).toBe(false);
    expect(pageNos).toEqual([1, 2, 3, 4]);
    expect(new Set(pageNos).size).toBe(4);
    expect(historyCalls).toHaveLength(4);
    expect(calls.some((call) => billedPath(call.url))).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(2_000);
  });

  it("keeps paging when the API returns fewer rows than the requested page size", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "0");
        const start = (pageNo - 1) * 25;
        const count = Math.max(0, Math.min(25, 60 - start));
        return jsonResponse({
          response: {
            data: Array.from({ length: count }, (_, index) =>
              fleetHistoryRecord({ sessionId: start + index + 1, usageBase: 1, totalDue: 0.2 }),
            ),
            totalResults: 60,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(60);
    expect(summary.pages_fetched).toBe(3);
    expect(calls.filter((call) => call.url.includes("/dx/charging/history"))).toHaveLength(3);
  });

  it("stops when a later page repeats earlier sessions", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: Array.from({ length: 50 }, (_, index) =>
              fleetHistoryRecord({ sessionId: index + 1, usageBase: 1, totalDue: 0.1 }),
            ),
            totalResults: 161,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(50);
    expect(summary.pages_fetched).toBe(2);
    expect(summary.truncated).toBe(true);
    expect(calls.filter((call) => call.url.includes("/dx/charging/history"))).toHaveLength(2);
  });

  it("drops charging-history rows for a different or disallowed VIN", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/dx/charging/history")) {
          return jsonResponse({
            response: {
              data: [
                fleetHistoryRecord({ sessionId: 51, usageBase: 5, totalDue: 2 }),
                fleetHistoryRecord({ sessionId: 52, usageBase: 9, totalDue: 4, vin: OTHER_VIN }),
              ],
              totalResults: 2,
            },
          });
        }
        return cachedFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: VIN },
    );
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(5);
    expect(summary.billed_cost).toBe(2);
    expect(summary.total_results).toBe(1);
  });

  it("keeps fees on an allowlisted charging record and drops other or missing VINs", async () => {
    const allowlist = allowlistFromVehicles([
      { vin: VIN, display_name: "Car", id: "101", vehicle_id: "201", state: "online", access_type: "OWNER", api_version: 71 },
    ]);
    const allowed = {
      ...fleetHistoryRecord({ sessionId: 61, usageBase: 5, totalDue: 2 }),
      invoices: [{ invoiceId: "inv-allowed", contentId: "content-allowed" }],
    };
    const missingVin = fleetHistoryRecord({ sessionId: 63, usageBase: 3, totalDue: 1 });
    delete missingVin.vin;
    const filtered = filterAllowlistedData(
      {
        response: {
          data: [
            allowed,
            fleetHistoryRecord({ sessionId: 62, usageBase: 9, totalDue: 4, vin: OTHER_VIN }),
            missingVin,
          ],
          totalResults: 3,
        },
      },
      allowlist,
      "charging",
    ) as { response: { data: Array<{ sessionId: number; fees: unknown[]; invoices: unknown[] }>; totalResults: number } };
    expect(filtered.response.data).toHaveLength(1);
    expect(filtered.response.data[0]?.sessionId).toBe(61);
    expect(filtered.response.data[0]?.fees).toHaveLength(1);
    expect(filtered.response.data[0]?.invoices).toEqual([{ invoiceId: "inv-allowed", contentId: "content-allowed" }]);
    expect(filtered.response.totalResults).toBe(1);

    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/dx/charging/history")) {
          return jsonResponse({
            response: {
              data: [allowed, fleetHistoryRecord({ sessionId: 62, usageBase: 9, totalDue: 4, vin: OTHER_VIN }), missingVin],
              totalResults: 3,
            },
          });
        }
        return cachedFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: VIN },
    );
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(5);
    expect(summary.billed_cost).toBe(2);
  });

  it("keeps a charging record with no VIN when no allowlist is configured", async () => {
    const missingVin = fleetHistoryRecord({ sessionId: 71, usageBase: 4, totalDue: 1.5 });
    delete missingVin.vin;
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({ response: { data: [missingVin], totalResults: 1 } });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(4);
  });

  it("keeps paging when allowlist filtering shortens a page", async () => {
    const { runtime, calls } = createTestRuntime(
      (call) => {
        if (call.url.includes("/dx/charging/history")) {
          const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "0");
          const start = (pageNo - 1) * 50;
          const count = Math.max(0, Math.min(50, 60 - start));
          return jsonResponse({
            response: {
              data: Array.from({ length: count }, (_, index) => {
                const sessionId = start + index + 1;
                const foreign = sessionId % 2 === 0;
                return fleetHistoryRecord({
                  sessionId,
                  usageBase: 1,
                  totalDue: 0.1,
                  vin: foreign ? OTHER_VIN : VIN,
                });
              }),
              totalResults: 60,
            },
          });
        }
        return cachedFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: VIN },
    );
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as Summary;
    expect(summary.session_count).toBe(30);
    expect(summary.total_kwh).toBe(30);
    expect(summary.pages_fetched).toBe(2);
    expect(summary.total_results).toBe(30);
    expect(summary.truncated).toBe(false);
    expect(calls.filter((call) => call.url.includes("/dx/charging/history"))).toHaveLength(2);
  });
});

interface Summary {
  session_count: number;
  total_kwh: number;
  billed_minutes: number;
  charging_minutes: number | null;
  billed_cost: number | null;
  estimated_cost: number | null;
  currency: string | null;
  billed_by_currency: Record<string, number> | null;
  net_by_currency: Record<string, number> | null;
  pages_fetched: number;
  total_results: number | null;
  truncated: boolean;
  woke_vehicle: boolean;
}

function fleetHistoryRecord(input: {
  sessionId: number;
  usageBase: number;
  totalDue: number;
  usageTier1?: number | null;
  currencyCode?: string;
  vin?: string;
  netDue?: number | null;
  extraFees?: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    vin: input.vin ?? VIN,
    siteLocationName: "Example Supercharger",
    chargeStartDateTime: "2026-01-01T00:00:00Z",
    chargeStopDateTime: "2026-01-01T00:30:00Z",
    unlatchDateTime: "2026-01-01T00:31:00Z",
    countryCode: "US",
    billingType: "IMMEDIATE",
    vehicleMakeType: "TESLA",
    invoices: [],
    fees: [
      chargingFee({
        usageBase: input.usageBase,
        usageTier1: input.usageTier1,
        totalDue: input.totalDue,
        currencyCode: input.currencyCode,
        netDue: input.netDue,
        uom: "KWH",
      }),
      ...(input.extraFees ?? []),
    ],
  };
}

function chargingFee(input: {
  usageBase: number;
  totalDue: number;
  usageTier1?: number | null;
  currencyCode?: string;
  netDue?: number | null;
  uom?: string;
}): Record<string, unknown> {
  return {
    feeType: "CHARGING",
    currencyCode: input.currencyCode ?? "USD",
    pricingType: "PAYMENT",
    uom: input.uom ?? "kwh",
    rateBase: 0.49,
    rateTier1: null,
    rateTier2: null,
    rateTier3: null,
    rateTier4: null,
    usageBase: input.usageBase,
    usageTier1: input.usageTier1 ?? null,
    usageTier2: null,
    usageTier3: null,
    usageTier4: null,
    totalBase: input.totalDue,
    totalTier1: null,
    totalTier2: null,
    totalTier3: null,
    totalTier4: null,
    totalDue: input.totalDue,
    netDue: input.netDue ?? null,
    isPaid: true,
    status: "PAID",
  };
}

function billedPath(url: string): boolean {
  return url.endsWith("/wake_up") || url.includes("/command/") || (url.includes("/vehicle_data") && !url.includes("cached"));
}

function cachedFleetHandler(call: MockCall): Response {
  if (call.url.includes("/vehicle_data_cached")) {
    return jsonResponse({
      response: {
        charge_state: {
          charging_state: "Complete",
          battery_level: 72,
          battery_range: 240,
          charge_limit_soc: 80,
          minutes_to_full_charge: 0,
          timestamp: Date.now(),
        },
        climate_state: { inside_temp: 21, is_climate_on: false, timestamp: Date.now() },
        gui_settings: { gui_distance_units: "mi/hr", timestamp: Date.now() },
        vehicle_state: {
          locked: true,
          sentry_mode: true,
          df: 0,
          dr: 0,
          pf: 0,
          pr: 0,
          ft: 0,
          rt: 0,
          fd_window: 0,
          fp_window: 0,
          rd_window: 0,
          rp_window: 0,
          timestamp: Date.now(),
        },
      },
    });
  }
  if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
    return jsonResponse(SAMPLE_VEHICLES);
  }
  return defaultFleetHandler(call);
}
