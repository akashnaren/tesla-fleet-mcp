import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { allowlistFromVehicles, filterAllowlistedData } from "../src/vehicle-allowlist.js";
import { withChargingPageFlags } from "../src/mcp/workflows.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const ALLOWED_VIN = "5YJ3E1EA1KF000001";
const BLOCKED_VIN = "5YJ3E1EA1KF000002";

const allowlist = allowlistFromVehicles(
  [{ vin: ALLOWED_VIN, display_name: "Car A", id: "101", vehicle_id: "201", state: "online", access_type: "OWNER", api_version: 71 }],
  [
    { vin: ALLOWED_VIN, display_name: "Car A", id: "101", vehicle_id: "201", state: "online", access_type: "OWNER", api_version: 71 },
    { vin: BLOCKED_VIN, display_name: "Car B", id: "102", vehicle_id: "202", state: "online", access_type: "OWNER", api_version: 71 },
  ],
);

describe("charging page flags and leftover metadata", () => {
  it("adds has_more and truncated without exposing Tesla's unfiltered total", async () => {
    const payload = {
      response: {
        data: [
          { vin: ALLOWED_VIN, sessionId: "keep-page", fees: [{ uom: "kwh", usageBase: 4, totalDue: 1.5 }] },
          { vin: BLOCKED_VIN, sessionId: "drop-page", fees: [{ uom: "kwh", usageBase: 9, totalDue: 8.8 }] },
        ],
        totalResults: 161,
      },
      totalResults: 161,
    };
    const { runtime } = createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const historyText = await callTool(runtime, "charging_history", { pageSize: 50 });
    expect(historyText).toContain("keep-page");
    expect(historyText).not.toContain("drop-page");
    expect(historyText).not.toContain(BLOCKED_VIN);
    expect(historyText).toContain('"has_more":true');
    expect(historyText).toContain('"truncated":true');
    expect(historyText).not.toMatch(/"totalResults":\s*161/);
    expect(historyText).not.toContain('"total_results":161');

    const sessionsText = await callTool(
      createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN }).runtime,
      "charging_sessions",
      { limit: 50, offset: 0 },
    );
    expect(sessionsText).toContain('"has_more":true');
    expect(sessionsText).toContain('"truncated":true');
    expect(sessionsText).not.toMatch(/"totalResults":\s*161/);
    expect(sessionsText).not.toContain(BLOCKED_VIN);
  });

  it("marks a complete page has_more false", async () => {
    const payload = {
      response: {
        data: [{ vin: ALLOWED_VIN, sessionId: "only-page", fees: [{ uom: "kwh", usageBase: 2, totalDue: 1 }] }],
        totalResults: 1,
      },
    };
    const { runtime } = createTestRuntime(chargingHandler(payload), { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const historyText = await callTool(runtime, "charging_history", {});
    expect(historyText).toContain("only-page");
    expect(historyText).toContain('"has_more":false');
    expect(historyText).toContain('"truncated":false');
  });

  it("drops leftover metadata from a bare top-level other-car object", () => {
    const filtered = filterAllowlistedData(
      {
        vin: BLOCKED_VIN,
        sessionId: "other-top",
        usageBase: 73,
        totalDue: 91,
        fees: [{ usageBase: 73, totalDue: 91 }],
      },
      allowlist,
      "charging",
    );
    expect(filtered).toBeNull();
    const byId = filterAllowlistedData(
      { vehicle_id: 202, sessionId: "other-id", usageBase: 73, totalDue: 91 },
      allowlist,
      "charging",
    );
    expect(byId).toBeNull();
    const kept = filterAllowlistedData(
      { vin: ALLOWED_VIN, sessionId: "keep-top", fees: [{ usageBase: 5, totalDue: 2 }] },
      allowlist,
      "charging",
    );
    expect(JSON.stringify(kept)).toContain("keep-top");
  });

  it("drops an unidentified metadata wrapper", () => {
    const wrapped = filterAllowlistedData(
      { metadata: { usageBase: 73, totalDue: 91, amount: 91 } },
      allowlist,
      "charging",
    );
    expect(JSON.stringify(wrapped)).not.toContain("73");
    expect(JSON.stringify(wrapped)).not.toContain("91");

    const nested = filterAllowlistedData(
      {
        response: {
          data: [{ vin: ALLOWED_VIN, sessionId: "keep-meta", fees: [{ usageBase: 5, totalDue: 2 }] }],
          metadata: { usageBase: 73, totalDue: 91, amount: 91 },
        },
        totalResults: 1,
      },
      allowlist,
      "charging",
    );
    const serialized = JSON.stringify(nested);
    expect(serialized).toContain("keep-meta");
    expect(serialized).not.toContain("73");
    expect(serialized).not.toContain("91");
    expect(serialized).not.toContain('"metadata"');
  });

  it("leaves the long-alphanumeric VIN heuristic unchanged", () => {
    const filtered = filterAllowlistedData(
      {
        response: {
          data: [
            {
              vin: ALLOWED_VIN,
              sessionId: "keep-heuristic",
              note: `session for ${BLOCKED_VIN}`,
              fees: [{ usageBase: 5, totalDue: 2 }],
            },
          ],
        },
      },
      allowlist,
      "charging",
    );
    expect(JSON.stringify(filtered)).not.toContain("keep-heuristic");
    expect(JSON.stringify(filtered)).not.toContain(BLOCKED_VIN);
  });

  it("computes flags from the raw page before allowlist rewrite", () => {
    const raw = { response: { data: [{ sessionId: "a" }, { sessionId: "b" }], totalResults: 4 } };
    const filtered = { response: { data: [{ sessionId: "a" }], totalResults: 1 } };
    expect(withChargingPageFlags(filtered, raw, { pageSize: 2 })).toMatchObject({
      has_more: true,
      truncated: true,
      response: { totalResults: 1 },
    });
  });
});

function chargingHandler(payload: unknown): (call: MockCall) => Response {
  return (call) => {
    if (call.url.includes("/dx/charging/history") || call.url.includes("/dx/charging/sessions")) {
      return jsonResponse(payload);
    }
    if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
      return jsonResponse(SAMPLE_VEHICLES);
    }
    return defaultFleetHandler(call);
  };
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
