import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { getChargingSummary } from "../src/mcp/workflows.js";
import { allowlistFromVehicles, filterAllowlistedData } from "../src/vehicle-allowlist.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const ALLOWED_VIN = "5YJ3E1EA1KF000001";
const BLOCKED_VIN = "5YJ3E1EA1KF000002";
const ALLOWED_VEHICLE_ID = 201;
const BLOCKED_VEHICLE_ID = 202;

const allowlist = allowlistFromVehicles(
  [{ vin: ALLOWED_VIN, display_name: "Car A", id: "101", vehicle_id: "201", state: "online", access_type: "OWNER", api_version: 71 }],
  [
    { vin: ALLOWED_VIN, display_name: "Car A", id: "101", vehicle_id: "201", state: "online", access_type: "OWNER", api_version: 71 },
    { vin: BLOCKED_VIN, display_name: "Car B", id: "102", vehicle_id: "202", state: "online", access_type: "OWNER", api_version: 71 },
  ],
);

describe("charging allowlist hold cases", () => {
  it("recomputes total_results after dropping a disallowed charging record", async () => {
    const payload = {
      response: {
        data: [
          historyRow({ sessionId: "keep-1", vin: ALLOWED_VIN, totalDue: 2.25 }),
          historyRow({ sessionId: "drop-1", vin: BLOCKED_VIN, totalDue: 9.91 }),
        ],
        totalResults: 2,
        extras: [{ sessionId: "alt-unidentified", fees: [{ totalDue: 7.77 }] }],
      },
    };
    const filtered = filterAllowlistedData(payload, allowlist, "charging");
    const serialized = JSON.stringify(filtered);
    expect(serialized).toContain("keep-1");
    expect(serialized).not.toContain(BLOCKED_VIN);
    expect(serialized).not.toContain("drop-1");
    expect(serialized).not.toContain("9.91");
    expect(serialized).not.toContain("7.77");
    expect(serialized).not.toContain("alt-unidentified");
    expect(serialized).toMatch(/"totalResults":\s*1/);
    expect(serialized).not.toMatch(/"totalResults":\s*2/);

    const { runtime } = createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const summaryText = await callTool(runtime, "get_charging_summary", { vin: ALLOWED_VIN });
    expect(summaryText).toContain('"session_count":1');
    expect(summaryText).toContain('"total_results":1');
    expect(summaryText).not.toContain('"total_results":2');
    expect(summaryText).not.toContain(BLOCKED_VIN);
    expect(summaryText).not.toContain("9.91");

    const historyText = await callTool(runtime, "charging_history", {});
    expect(historyText).toContain("keep-1");
    expect(historyText).not.toContain(BLOCKED_VIN);
    expect(historyText).not.toContain("9.91");
    expect(historyText).not.toMatch(/"totalResults":\s*2/);

    const sessionsText = await callTool(
      createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN }).runtime,
      "charging_sessions",
      {},
    );
    expect(sessionsText).not.toContain(BLOCKED_VIN);
    expect(sessionsText).not.toContain("9.91");
  });

  it("drops a record whose allowed VIN conflicts with a disallowed vehicle_id", async () => {
    const payload = {
      response: {
        data: [
          {
            ...historyRow({ sessionId: "conflict-1", vin: ALLOWED_VIN, totalDue: 4.44 }),
            vehicle_id: BLOCKED_VEHICLE_ID,
            vehicleId: BLOCKED_VEHICLE_ID,
            fees: [{ totalDue: 4.44, currencyCode: "USD", uom: "kwh", usageBase: 4, note: "conflict-fee" }],
          },
          historyRow({ sessionId: "keep-2", vin: ALLOWED_VIN, totalDue: 2.25, vehicle_id: ALLOWED_VEHICLE_ID }),
        ],
        totalResults: 2,
      },
    };
    const serialized = JSON.stringify(filterAllowlistedData(payload, allowlist, "charging"));
    expect(serialized).toContain("keep-2");
    expect(serialized).not.toContain("conflict-1");
    expect(serialized).not.toContain("conflict-fee");
    expect(serialized).not.toContain("4.44");
    expect(serialized).not.toContain(String(BLOCKED_VEHICLE_ID));
    expect(serialized).not.toContain(BLOCKED_VIN);

    const { runtime } = createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    for (const tool of ["charging_history", "charging_sessions", "get_charging_summary"] as const) {
      const text = await callTool(runtime, tool, tool === "get_charging_summary" ? { vin: ALLOWED_VIN } : {});
      expect(text).not.toContain("conflict-1");
      expect(text).not.toContain("4.44");
      expect(text).not.toMatch(/\b202\b/);
      expect(text).not.toContain(BLOCKED_VIN);
    }
  });

  it("keeps unidentified nested entries only inside a matched charging record", async () => {
    const payload = {
      response: {
        data: [
          {
            ...historyRow({ sessionId: "keep-3", vin: ALLOWED_VIN, totalDue: 2.25 }),
            fees: [{ totalDue: 2.25, currencyCode: "USD", uom: "kwh", usageBase: 2, note: "nested-fee" }],
            invoices: [{ invoiceId: "inv-nested", contentId: "content-nested" }],
          },
          { sessionId: "top-unidentified", fees: [{ totalDue: 1.11, note: "top-fee" }] },
        ],
        extras: [{ sessionId: "alt-root", fees: [{ totalDue: 7.77, note: "alt-fee" }] }],
        orphan: { sessionId: "orphan-unidentified", amount: 1.11 },
        totalResults: 2,
      },
    };
    const serialized = JSON.stringify(filterAllowlistedData(payload, allowlist, "charging"));
    expect(serialized).toContain("nested-fee");
    expect(serialized).toContain("inv-nested");
    expect(serialized).not.toContain("top-unidentified");
    expect(serialized).not.toContain("1.11");
    expect(serialized).not.toContain("alt-root");
    expect(serialized).not.toContain("7.77");
    expect(serialized).not.toContain("orphan-unidentified");

    const { runtime } = createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const historyText = await callTool(runtime, "charging_history", {});
    expect(historyText).toContain("nested-fee");
    expect(historyText).not.toContain("top-unidentified");
    expect(historyText).not.toContain("1.11");
    expect(historyText).not.toContain("7.77");
    expect(historyText).not.toContain(BLOCKED_VIN);
  });

  it("drops a nested adjustment that names a disallowed vehicle_id", async () => {
    const payload = {
      response: {
        data: [
          {
            ...historyRow({ sessionId: "keep-4", vin: ALLOWED_VIN, totalDue: 2.25 }),
            adjustments: [{ vehicle_id: BLOCKED_VEHICLE_ID, amount: 8.88, label: "nested-adj" }],
            adjustment: { vehicleId: BLOCKED_VEHICLE_ID, amount: 8.88, label: "nested-object-adj" },
          },
        ],
        totalResults: 1,
      },
    };
    const serialized = JSON.stringify(filterAllowlistedData(payload, allowlist, "charging"));
    expect(serialized).not.toContain("keep-4");
    expect(serialized).not.toContain("nested-adj");
    expect(serialized).not.toContain("nested-object-adj");
    expect(serialized).not.toContain("8.88");
    expect(serialized).not.toContain(String(BLOCKED_VEHICLE_ID));
    expect(serialized).not.toContain(BLOCKED_VIN);

    const { runtime } = createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const historyText = await callTool(runtime, "charging_history", {});
    expect(historyText).not.toContain("nested-adj");
    expect(historyText).not.toContain("8.88");
    expect(historyText).not.toMatch(/\b202\b/);
    expect(historyText).not.toContain(BLOCKED_VIN);

    const keyed = JSON.stringify(
      filterAllowlistedData(
        {
          response: {
            data: [
              {
                ...historyRow({ sessionId: "keep-5", vin: ALLOWED_VIN, totalDue: 2.25 }),
                byVin: { [BLOCKED_VIN]: { amount: 6.66, label: "keyed-vin" } },
              },
            ],
            totalResults: 1,
          },
        },
        allowlist,
        "charging",
      ),
    );
    expect(keyed).not.toContain("keyed-vin");
    expect(keyed).not.toContain("6.66");
    expect(keyed).not.toContain(BLOCKED_VIN);
  });

  it("rounds billed cost to the currency minor unit", async () => {
    const jpy = (await getChargingSummary(
      createTestRuntime((call) => {
        if (call.url.includes("/dx/charging/history")) {
          return jsonResponse({
            response: {
              data: [historyRow({ sessionId: "jpy-1", vin: ALLOWED_VIN, totalDue: 18.6, currencyCode: "JPY" })],
              totalResults: 1,
            },
          });
        }
        return cachedFleetHandler(call);
      }).runtime,
      { vin: ALLOWED_VIN },
    )) as { billed_cost: number | null; currency: string | null };
    expect(jpy.currency).toBe("JPY");
    expect(jpy.billed_cost).toBe(19);

    const kwd = (await getChargingSummary(
      createTestRuntime((call) => {
        if (call.url.includes("/dx/charging/history")) {
          return jsonResponse({
            response: {
              data: [historyRow({ sessionId: "kwd-1", vin: ALLOWED_VIN, totalDue: 1.2346, currencyCode: "KWD" })],
              totalResults: 1,
            },
          });
        }
        return cachedFleetHandler(call);
      }).runtime,
      { vin: ALLOWED_VIN },
    )) as { billed_cost: number | null; currency: string | null };
    expect(kwd.currency).toBe("KWD");
    expect(kwd.billed_cost).toBe(1.235);
  });

  it("dedupes overlapping charging-history pages by sessionId", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "0");
        const start = pageNo === 1 ? 1 : 26;
        return jsonResponse({
          response: {
            data: Array.from({ length: 50 }, (_, index) =>
              historyRow({ sessionId: String(start + index), vin: ALLOWED_VIN, totalDue: 0.1, usageBase: 1 }),
            ),
            totalResults: 75,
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
    expect(summary.session_count).toBe(75);
    expect(summary.total_kwh).toBe(75);
    expect(summary.billed_cost).toBe(7.5);
  });

  it("does not return a disallowed invoice or its amounts", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: {
            data: [
              {
                ...historyRow({ sessionId: "keep-inv", vin: ALLOWED_VIN, totalDue: 2.25 }),
                invoices: [{ contentId: "inv-allowed" }],
              },
              {
                ...historyRow({ sessionId: "drop-inv", vin: BLOCKED_VIN, totalDue: 9.91 }),
                invoices: [{ contentId: "inv-blocked" }],
              },
            ],
            totalResults: 2,
          },
        });
      }
      if (call.url.includes("/dx/charging/invoice/")) {
        return jsonResponse({
          vin: BLOCKED_VIN,
          vehicle_id: BLOCKED_VEHICLE_ID,
          amount: 9.91,
          contentId: "inv-blocked",
        });
      }
      return cachedFleetHandler(call);
    }, { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const text = await callTool(runtime, "charging_invoice", { id: "inv-blocked" });
    expect(text).not.toContain(BLOCKED_VIN);
    expect(text).not.toMatch(/\b202\b/);
    expect(text).not.toContain("9.91");
  });
});

function historyRow(input: {
  sessionId: string;
  vin: string;
  totalDue: number;
  usageBase?: number;
  currencyCode?: string;
  vehicle_id?: number;
}): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    vin: input.vin,
    ...(input.vehicle_id !== undefined ? { vehicle_id: input.vehicle_id } : {}),
    fees: [
      {
        feeType: "CHARGING",
        currencyCode: input.currencyCode ?? "USD",
        uom: "kwh",
        usageBase: input.usageBase ?? 2,
        totalDue: input.totalDue,
        netDue: input.totalDue,
      },
    ],
  };
}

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
