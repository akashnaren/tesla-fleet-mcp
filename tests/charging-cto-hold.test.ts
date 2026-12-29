import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { getChargingSummary } from "../src/mcp/workflows.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const ALLOWED_VIN = "5YJ3E1EA1KF000001";
const OTHER_VIN = "5YJ3E1EA1KF000002";
const BLOCKED_VEHICLE_ID = 202;

describe("charging CTO hold fixtures", () => {
  it("drops a top-level charging record whose nested object names a disallowed vehicle id", async () => {
    const payload = {
      response: {
        data: [
          {
            sessionId: "allowed-clean",
            vin: ALLOWED_VIN,
            fees: [{ uom: "kwh", usageBase: 5, totalDue: 2, currencyCode: "USD" }],
            invoices: [{ contentId: "inv-clean" }],
          },
          {
            sessionId: "nested-leak",
            vin: ALLOWED_VIN,
            fees: [{ uom: "kwh", usageBase: 5, totalDue: 2, currencyCode: "USD" }],
            invoices: [{ contentId: "inv-parent" }],
            adjustments: [
              {
                id: BLOCKED_VEHICLE_ID,
                usageBase: 73,
                totalDue: 91,
                currencyCode: "USD",
                uom: "kwh",
                contentId: "inv-nested",
              },
            ],
          },
          {
            sessionId: "fee-leak",
            vin: ALLOWED_VIN,
            fees: [{ uom: "kwh", usageBase: 73, totalDue: 91, currencyCode: "USD", vehicle_id: BLOCKED_VEHICLE_ID }],
          },
        ],
        totalResults: 3,
      },
    };
    const { runtime } = createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const historyText = await callTool(runtime, "charging_history", {});
    const sessionsText = await callTool(runtime, "charging_sessions", {});
    const summary = (await getChargingSummary(runtime, { vin: ALLOWED_VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
    };
    for (const text of [historyText, sessionsText]) {
      expect(text).toContain("allowed-clean");
      expect(text).not.toContain("nested-leak");
      expect(text).not.toContain("fee-leak");
      expect(text).not.toContain("inv-nested");
      expect(text).not.toContain("73");
      expect(text).not.toContain("91");
      expect(text).not.toMatch(/\b202\b/);
    }
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(5);
    expect(summary.billed_cost).toBe(2);

    const invoice = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/invoice/")) {
        return jsonResponse({ contentId: "inv-nested", amount: 91, usageBase: 73 });
      }
      return chargingHandler(payload)(call);
    }, { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const invoiceText = await callTool(invoice.runtime, "charging_invoice", { id: "inv-nested" });
    expect(invoiceText).not.toContain("91");
    expect(invoiceText).not.toContain("73");
    expect(invoice.calls.some((call) => call.url.includes("/dx/charging/invoice/inv-nested"))).toBe(false);
  });

  it("does not expose Tesla totalResults when an allowlist returns only fetched rows", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "0");
        const start = (pageNo - 1) * 50;
        return jsonResponse({
          response: {
            data: Array.from({ length: 50 }, (_, index) => ({
              sessionId: `allowed-${start + index + 1}`,
              vin: ALLOWED_VIN,
              fees: [{ uom: "kwh", usageBase: 1, totalDue: 0.1, currencyCode: "USD" }],
            })),
            totalResults: 1500,
          },
        });
      }
      return cachedFleetHandler(call);
    }, { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const summary = (await getChargingSummary(runtime, { vin: ALLOWED_VIN })) as {
      session_count: number;
      total_results: number | null;
      pages_fetched: number;
      truncated: boolean;
    };
    expect(summary.pages_fetched).toBe(20);
    expect(summary.session_count).toBe(1000);
    expect(summary.total_results).toBe(1000);
    expect(summary.total_results).not.toBe(1500);
    expect(summary.truncated).toBe(true);
  });

  it("keeps paging invoices when a short page says more rows remain", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "1");
        if (pageNo === 1) {
          return jsonResponse({
            response: {
              data: Array.from({ length: 25 }, (_, index) => ({
                vin: ALLOWED_VIN,
                sessionId: `page1-${index}`,
                contentId: `inv-page1-${index}`,
              })),
              totalResults: 26,
            },
          });
        }
        return jsonResponse({
          response: {
            data: [{ vin: ALLOWED_VIN, sessionId: "page2", contentId: "inv-page2" }],
            totalResults: 26,
          },
        });
      }
      if (call.url.includes("/dx/charging/invoice/inv-page2")) {
        return new Response("pdf-bytes", { status: 200, headers: { "content-type": "application/pdf" } });
      }
      return cachedFleetHandler(call);
    }, { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const text = await callTool(runtime, "charging_invoice", { id: "inv-page2" });
    expect(text).not.toMatch(/vehicle_not_allowed|not associated/i);
    expect(calls.some((call) => call.url.includes("/dx/charging/invoice/inv-page2"))).toBe(true);
    expect(calls.filter((call) => call.url.includes("/dx/charging/history")).length).toBeGreaterThan(1);
  });

  it("dedupes charging sessions by vehicle and sessionId", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/dx/charging/history")) {
          const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "1");
          if (pageNo === 1) {
            return jsonResponse({
              response: {
                data: [
                  {
                    sessionId: 77,
                    vin: OTHER_VIN,
                    fees: [{ uom: "kwh", usageBase: 73, totalDue: 91, currencyCode: "USD" }],
                  },
                ],
                totalResults: 2,
              },
            });
          }
          return jsonResponse({
            response: {
              data: [
                {
                  sessionId: 77,
                  vin: ALLOWED_VIN,
                  fees: [{ uom: "kwh", usageBase: 5, totalDue: 2, currencyCode: "USD" }],
                },
              ],
              totalResults: 2,
            },
          });
        }
        return cachedFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: ALLOWED_VIN },
    );
    const summary = (await getChargingSummary(runtime, { vin: ALLOWED_VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
    };
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(5);
    expect(summary.billed_cost).toBe(2);

    const both = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [
              {
                sessionId: 88,
                vin: ALLOWED_VIN,
                fees: [{ uom: "kwh", usageBase: 5, totalDue: 2, currencyCode: "USD" }],
              },
              {
                sessionId: 88,
                fees: [{ uom: "kwh", usageBase: 73, totalDue: 91, currencyCode: "USD" }],
              },
            ],
            totalResults: 2,
          },
        });
      }
      return cachedFleetHandler(call);
    }, { TESLA_ALLOWED_VINS: `${ALLOWED_VIN},${OTHER_VIN}` });
    const bothSummary = (await getChargingSummary(both.runtime, { vin: ALLOWED_VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
    };
    expect(bothSummary.session_count).toBe(1);
    expect(bothSummary.total_kwh).toBe(5);
    expect(bothSummary.billed_cost).toBe(2);
  });

  it("keeps distinct sessions that share a start time when sessionId is missing", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [
              {
                vin: ALLOWED_VIN,
                chargeStartDateTime: "2026-01-01T00:00:00Z",
                fees: [{ uom: "kwh", usageBase: 5, totalDue: 2, currencyCode: "USD" }],
              },
              {
                vin: ALLOWED_VIN,
                chargeStartDateTime: "2026-01-01T00:00:00Z",
                fees: [{ uom: "kwh", usageBase: 3, totalDue: 1, currencyCode: "USD" }],
              },
            ],
            totalResults: 2,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: ALLOWED_VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
    };
    expect(summary.session_count).toBe(2);
    expect(summary.total_kwh).toBe(8);
    expect(summary.billed_cost).toBe(3);
  });

  it("matches a VIN-less charging row to its vehicle_id before deduping", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/dx/charging/history")) {
          return jsonResponse({
            response: {
              data: [
                {
                  sessionId: 88,
                  vehicle_id: 202,
                  fees: [{ uom: "kwh", usageBase: 73, totalDue: 91, currencyCode: "USD" }],
                },
                {
                  sessionId: 88,
                  vin: ALLOWED_VIN,
                  fees: [{ uom: "kwh", usageBase: 5, totalDue: 2, currencyCode: "USD" }],
                },
              ],
              totalResults: 2,
            },
          });
        }
        return cachedFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: `${ALLOWED_VIN},${OTHER_VIN}` },
    );
    const summary = (await getChargingSummary(runtime, { vin: ALLOWED_VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
    };
    expect(summary.session_count).toBe(1);
    expect(summary.total_kwh).toBe(5);
    expect(summary.billed_cost).toBe(2);
  });

  it("marks the summary truncated when an empty page arrives before totalResults", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "1");
        if (pageNo === 1) {
          return jsonResponse({
            response: {
              data: Array.from({ length: 50 }, (_, index) => ({
                sessionId: `kept-${index + 1}`,
                vin: ALLOWED_VIN,
                fees: [{ uom: "kwh", usageBase: 1, totalDue: 0.1, currencyCode: "USD" }],
              })),
              totalResults: 60,
            },
          });
        }
        return jsonResponse({
          response: {
            data: [],
            totalResults: 60,
          },
        });
      }
      return cachedFleetHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: ALLOWED_VIN })) as {
      session_count: number;
      pages_fetched: number;
      truncated: boolean;
    };
    expect(summary.session_count).toBe(50);
    expect(summary.pages_fetched).toBe(2);
    expect(summary.truncated).toBe(true);
  });
});

function chargingHandler(payload: unknown): (call: MockCall) => Response {
  return (call) => {
    if (call.url.includes("/dx/charging/history") || call.url.includes("/dx/charging/sessions")) {
      return jsonResponse(payload);
    }
    return cachedFleetHandler(call);
  };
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
      },
    });
  }
  if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
    return jsonResponse(SAMPLE_VEHICLES);
  }
  return defaultFleetHandler(call);
}

async function callTool(
  runtime: ReturnType<typeof createTestRuntime>["runtime"],
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    return content
      .map((item) => (item && typeof item === "object" && "text" in item ? String(item.text) : ""))
      .join("\n");
  } finally {
    await client.close();
    await server.close();
  }
}
