import { afterEach, describe, expect, it } from "vitest";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, type MockCall } from "./helpers.js";

const FAMILY_TOKEN = "family-token-value";
const ALLOWED_VIN = "5YJ3E1EA1KF000001";
const BLOCKED_VIN = "5YJ3E1EA1KF000002";

describe("per-client allowed_vehicles", () => {
  afterEach(() => {
    resetAuthRateLimiter();
  });

  it("blocks fleet_status, charging_history, and charging_sessions for a disallowed VIN", async () => {
    const { runtime, calls } = createTestRuntime(allowlistFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKENS: JSON.stringify([
        {
          id: "family-phone",
          token: FAMILY_TOKEN,
          default_vehicle: ALLOWED_VIN,
          allowed_vehicles: [ALLOWED_VIN],
        },
      ]),
    });
    runtime.config.port = 0;

    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      const sessionId = await openSession(address.port, FAMILY_TOKEN);

      const fleetExplicit = await callTool(address.port, sessionId, "fleet_status", { vins: [BLOCKED_VIN] });
      expect(fleetExplicit.isError).toBe(true);
      expect(fleetExplicit.text).toMatch(/not allowed|allowed_vehicles/i);
      expect(calls.some((call) => call.url.includes("/fleet_status") && call.body.includes(BLOCKED_VIN))).toBe(false);

      const fleetOmitted = await callTool(address.port, sessionId, "fleet_status", {});
      expect(fleetOmitted.isError).not.toBe(true);
      expect(fleetOmitted.text).toContain(ALLOWED_VIN);
      expect(fleetOmitted.text).not.toContain(BLOCKED_VIN);

      const historyExplicit = await callTool(address.port, sessionId, "charging_history", { vin: BLOCKED_VIN });
      expect(historyExplicit.isError).toBe(true);
      expect(historyExplicit.text).toMatch(/not allowed|allowed_vehicles/i);
      expect(historyExplicit.text).not.toContain("history-blocked");

      const historyOmitted = await callTool(address.port, sessionId, "charging_history", {});
      expect(historyOmitted.isError).not.toBe(true);
      expect(historyOmitted.text).toContain("history-allowed");
      expect(historyOmitted.text).not.toContain("history-blocked");
      expect(historyOmitted.text).not.toContain("history-novin");
      expect(historyOmitted.text).not.toContain(BLOCKED_VIN);
      expect(historyOmitted.text).not.toMatch(/"totalResults":\s*3/);

      const sessionsExplicit = await callTool(address.port, sessionId, "charging_sessions", { vin: BLOCKED_VIN });
      expect(sessionsExplicit.isError).toBe(true);
      expect(sessionsExplicit.text).toMatch(/not allowed|allowed_vehicles/i);
      expect(sessionsExplicit.text).not.toContain("session-blocked");

      const sessionsOmitted = await callTool(address.port, sessionId, "charging_sessions", {});
      expect(sessionsOmitted.isError).not.toBe(true);
      expect(sessionsOmitted.text).toContain("session-allowed");
      expect(sessionsOmitted.text).not.toContain("session-blocked");
      expect(sessionsOmitted.text).not.toContain("session-novin");
      expect(sessionsOmitted.text).not.toContain(BLOCKED_VIN);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

function allowlistFleetHandler(call: MockCall): Response {
  if (call.url.includes("/api/1/vehicles/fleet_status")) {
    const body = JSON.parse(call.body || "{}") as { vins?: string[] };
    const vins = body.vins ?? [];
    return jsonResponse({
      response: {
        key_paired_vins: vins,
        vehicle_info: Object.fromEntries(vins.map((vin) => [vin, { firmware_version: "2026.1" }])),
      },
    });
  }
  if (call.url.includes("/api/1/dx/charging/history")) {
    return jsonResponse({
      response: [
        { vin: ALLOWED_VIN, sessionId: "history-allowed", contentId: "inv-allowed" },
        { vin: BLOCKED_VIN, sessionId: "history-blocked", contentId: "inv-blocked" },
        { sessionId: "history-novin", contentId: "inv-novin" },
      ],
      count: 3,
      totalResults: 3,
      summary: { vins: [ALLOWED_VIN, BLOCKED_VIN], sessions: 3 },
    });
  }
  if (call.url.includes("/api/1/dx/charging/sessions")) {
    return jsonResponse({
      response: {
        data: [
          { vin: ALLOWED_VIN, session_id: "session-allowed" },
          { vin: BLOCKED_VIN, session_id: "session-blocked" },
          { session_id: "session-novin" },
        ],
        total: 3,
      },
    });
  }
  return defaultFleetHandler(call);
}

async function openSession(port: number, token: string): Promise<string> {
  const initialize = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  });
  const sessionId = initialize.headers.get("mcp-session-id");
  if (!sessionId) {
    throw new Error("initialize did not return mcp-session-id");
  }
  return sessionId;
}

async function callTool(
  port: number,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${FAMILY_TOKEN}`,
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await response.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return {
    isError: body.result?.isError === true,
    text: body.result?.content?.[0]?.text ?? "",
  };
}
