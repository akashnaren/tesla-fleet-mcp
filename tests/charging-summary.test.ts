import { describe, expect, it } from "vitest";
import { getChargingSummary } from "../src/mcp/workflows.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";

describe("get_charging_summary field mapping", () => {
  it("sums Supercharger chargingPackage energy and fee totals with currency", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [
              {
                vin: VIN,
                siteLocationName: "Example Supercharger",
                chargingPackage: { energyApplied: 48.6, distance: 180, distanceUnit: "km" },
                fees: [
                  {
                    feeType: "CHARGING",
                    currencyCode: "EUR",
                    usageBase: 48.6,
                    uom: "kWh",
                    totalDue: 11.17,
                  },
                  {
                    feeType: "PARKING",
                    currencyCode: "EUR",
                    usageBase: 12,
                    uom: "min",
                    totalDue: 0,
                  },
                ],
              },
            ],
            totalResults: 1,
            hasMoreData: false,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
      estimated_cost: number | null;
      currency: string | null;
      billed_by_currency: Record<string, number> | null;
      pages_fetched: number;
      truncated: boolean;
      woke_vehicle: boolean;
    };
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(48.6);
    expect(summary.billed_cost).toBe(11.2);
    expect(summary.estimated_cost).toBe(11.2);
    expect(summary.currency).toBe("EUR");
    expect(summary.billed_by_currency).toEqual({ EUR: 11.2 });
    expect(summary.pages_fetched).toBe(1);
    expect(summary.truncated).toBe(false);
    expect(summary.woke_vehicle).toBe(false);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/vehicle_data") && !call.url.includes("cached"))).toBe(false);
  });

  it("does not count parking minutes as kWh or double-count chargingPackage energy", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: [
            {
              vin: VIN,
              chargingPackage: { energyApplied: 20 },
              fees: [
                { feeType: "CHARGING", usageBase: 20, uom: "kWh", totalDue: 6, currencyCode: "USD" },
                { feeType: "PARKING", usageBase: 15, uom: "min", totalDue: 3, currencyCode: "USD" },
              ],
            },
            {
              vin: VIN,
              fees: [
                { feeType: "CHARGING", usageBase: 10.5, uom: "kWh", totalDue: 4, currencyCode: "USD" },
                { feeType: "CONGESTION", usageBase: 8, uom: "min", totalDue: 1, currencyCode: "USD" },
              ],
            },
          ],
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
      currency: string | null;
    };
    expect(summary.session_count).toBe(2);
    expect(summary.total_kwh).toBe(30.5);
    expect(summary.billed_cost).toBe(14);
    expect(summary.currency).toBe("USD");
  });

  it("keeps mixed currencies separate instead of adding them", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: [
            {
              vin: VIN,
              chargingPackage: { energyApplied: 10 },
              fees: [{ feeType: "CHARGING", totalDue: 4, currencyCode: "USD", uom: "kWh", usageBase: 10 }],
            },
            {
              vin: VIN,
              chargingPackage: { energyApplied: 12 },
              fees: [{ feeType: "CHARGING", totalDue: 5, currencyCode: "EUR", uom: "kWh", usageBase: 12 }],
            },
          ],
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as {
      total_kwh: number;
      billed_cost: number | null;
      estimated_cost: number | null;
      currency: string | null;
      billed_by_currency: Record<string, number> | null;
    };
    expect(summary.total_kwh).toBe(22);
    expect(summary.billed_cost).toBeNull();
    expect(summary.estimated_cost).toBeNull();
    expect(summary.currency).toBeNull();
    expect(summary.billed_by_currency).toEqual({ USD: 4, EUR: 5 });
  });

  it("pages past the first 50 charging-history rows", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "1");
        if (pageNo === 1) {
          return jsonResponse({
            response: {
              data: Array.from({ length: 50 }, (_, index) => ({
                vin: VIN,
                sessionId: index + 1,
                chargingPackage: { energyApplied: 1 },
                fees: [{ feeType: "CHARGING", totalDue: 0.5, currencyCode: "USD", uom: "kWh", usageBase: 1 }],
              })),
              totalResults: 52,
              hasMoreData: true,
            },
          });
        }
        return jsonResponse({
          response: {
            data: [
              {
                vin: VIN,
                sessionId: 51,
                chargingPackage: { energyApplied: 2 },
                fees: [{ feeType: "CHARGING", totalDue: 1, currencyCode: "USD", uom: "kWh", usageBase: 2 }],
              },
              {
                vin: VIN,
                sessionId: 52,
                chargingPackage: { energyApplied: 3 },
                fees: [{ feeType: "CHARGING", totalDue: 1.5, currencyCode: "USD", uom: "kWh", usageBase: 3 }],
              },
            ],
            totalResults: 52,
            hasMoreData: false,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
      pages_fetched: number;
      truncated: boolean;
    };
    expect(summary.session_count).toBe(52);
    expect(summary.total_kwh).toBe(55);
    expect(summary.billed_cost).toBe(27.5);
    expect(summary.pages_fetched).toBe(2);
    expect(summary.truncated).toBe(false);
    expect(calls.filter((call) => call.url.includes("/dx/charging/history")).length).toBe(2);
  });
});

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
