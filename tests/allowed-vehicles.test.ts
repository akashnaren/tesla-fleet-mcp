import { afterEach, describe, expect, it } from "vitest";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, type MockCall } from "./helpers.js";

const FAMILY_TOKEN = "family-token-value";
const ALLOWED_VIN = "7SAYGDEE5PA042427";
const BLOCKED_VIN = "7SAYGDEE1RF152509";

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

  it("drops vehicle_id-only rows unless they map to an allowed VIN", async () => {
    const { runtime } = createTestRuntime(allowlistFleetHandler, {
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

      const history = await callTool(address.port, sessionId, "charging_history", {});
      expect(history.isError).not.toBe(true);
      expect(history.text).toContain("history-allowed");
      expect(history.text).toContain("history-mapped");
      expect(history.text).not.toContain("history-id-blocked");
      expect(history.text).not.toContain("history-id-unknown");
      expect(history.text).not.toContain("history-novin");
      expect(history.text).not.toMatch(/"totalResults":\s*6/);

      const sessions = await callTool(address.port, sessionId, "charging_sessions", {});
      expect(sessions.isError).not.toBe(true);
      expect(sessions.text).toContain("session-allowed");
      expect(sessions.text).toContain("session-mapped");
      expect(sessions.text).not.toContain("session-id-blocked");
      expect(sessions.text).not.toContain("session-id-unknown");
      expect(sessions.text).not.toContain("session-novin");

      const orders = await callTool(address.port, sessionId, "user_orders", {});
      expect(orders.isError).not.toBe(true);
      expect(orders.text).toContain("order-allowed");
      expect(orders.text).toContain("order-mapped");
      expect(orders.text).not.toContain("order-id-blocked");
      expect(orders.text).not.toContain("order-unattributed");
      expect(orders.text).not.toContain(BLOCKED_VIN);

      const telemetry = await callTool(address.port, sessionId, "partner_telemetry_errors", {});
      expect(telemetry.isError).not.toBe(true);
      expect(telemetry.text).toContain("telemetry-allowed");
      expect(telemetry.text).toContain("telemetry-mapped");
      expect(telemetry.text).not.toContain("telemetry-id-blocked");
      expect(telemetry.text).not.toContain("telemetry-unattributed");

      const profile = await callTool(address.port, sessionId, "user_me", {});
      expect(profile.isError).not.toBe(true);
      expect(profile.text).toContain("owner@example.com");

      const features = await callTool(address.port, sessionId, "user_feature_config", {});
      expect(features.isError).not.toBe(true);
      expect(features.text).toContain("feature-allowed");
      expect(features.text).not.toContain("feature-id-blocked");
      expect(features.text).not.toContain("feature-unrelated-id");

      const energyDenied = await callTool(address.port, sessionId, "energy_products", {});
      expect(energyDenied.isError).toBe(true);
      expect(energyDenied.text).toMatch(/energy|allow_energy/i);
      expect(energyDenied.text).not.toContain("energy-site-allowed");

      const liveDenied = await callTool(address.port, sessionId, "energy_live_status", { energy_site_id: "55" });
      expect(liveDenied.isError).toBe(true);
      expect(liveDenied.text).toMatch(/energy|allow_energy/i);

      const backupDenied = await callTool(address.port, sessionId, "energy_backup_reserve", {
        energy_site_id: "55",
        backup_reserve_percent: 20,
        confirm: true,
      });
      expect(backupDenied.isError).toBe(true);
      expect(backupDenied.text).toMatch(/energy|allow_energy/i);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("allows energy tools only when a restricted client has allow_energy", async () => {
    const energyToken = "energy-token-value";
    const { runtime } = createTestRuntime(allowlistFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKENS: JSON.stringify([
        {
          id: "owner-energy",
          token: energyToken,
          default_vehicle: ALLOWED_VIN,
          allowed_vehicles: [ALLOWED_VIN],
          allow_energy: true,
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
      const sessionId = await openSession(address.port, energyToken);
      const products = await callTool(address.port, sessionId, "energy_products", {}, energyToken);
      expect(products.isError).not.toBe(true);
      expect(products.text).toContain("energy-site-allowed");
      expect(products.text).toContain(ALLOWED_VIN);
      expect(products.text).not.toContain("product-id-blocked");
      expect(products.text).not.toContain(BLOCKED_VIN);

      const live = await callTool(address.port, sessionId, "energy_live_status", { energy_site_id: "55" }, energyToken);
      expect(live.isError).not.toBe(true);
      expect(live.text).toContain("home-energy");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("drops records that mention a disallowed VIN in nested or mixed-case fields", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/api/1/dx/charging/history")) {
          return jsonResponse({
            response: [
              { VIN: ALLOWED_VIN, sessionId: "history-upper-vin" },
              { vin: ALLOWED_VIN, note: `also ${BLOCKED_VIN}`, sessionId: "history-mixed-vin" },
              { vehicle: { Vehicle_VIN: BLOCKED_VIN }, sessionId: "history-nested-vin" },
            ],
          });
        }
        return allowlistFleetHandler(call);
      },
      {
        MCP_TRANSPORT: "http",
        MCP_AUTH_TOKENS: JSON.stringify([
          {
            id: "family-phone",
            token: FAMILY_TOKEN,
            default_vehicle: ALLOWED_VIN,
            allowed_vehicles: [ALLOWED_VIN],
          },
        ]),
      },
    );
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port, FAMILY_TOKEN);
      const history = await callTool(address.port, sessionId, "charging_history", {});
      expect(history.isError).not.toBe(true);
      expect(history.text).toContain("history-upper-vin");
      expect(history.text).not.toContain("history-mixed-vin");
      expect(history.text).not.toContain("history-nested-vin");
      expect(history.text).not.toContain(BLOCKED_VIN);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("drops charging and order rows whose bare id matches a vehicle id but are otherwise unattributed", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/api/1/dx/charging/history")) {
          return jsonResponse({
            response: [
              { vin: ALLOWED_VIN, sessionId: "history-allowed" },
              { id: 101, sessionId: "history-bare-id-allowed-car" },
              { id: 201, sessionId: "history-bare-vehicle-id-allowed-car" },
            ],
          });
        }
        if (call.url.includes("/api/1/users/orders")) {
          return jsonResponse({
            response: [
              { vin: ALLOWED_VIN, order_id: "order-allowed" },
              { id: 101, order_id: "order-bare-id-allowed-car" },
              { id: 201, order_id: "order-bare-vehicle-id-allowed-car" },
            ],
          });
        }
        return allowlistFleetHandler(call);
      },
      restrictedEnv(),
    );
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port, FAMILY_TOKEN);
      const history = await callTool(address.port, sessionId, "charging_history", {});
      expect(history.isError).not.toBe(true);
      expect(history.text).toContain("history-allowed");
      expect(history.text).not.toContain("history-bare-id-allowed-car");
      expect(history.text).not.toContain("history-bare-vehicle-id-allowed-car");

      const orders = await callTool(address.port, sessionId, "user_orders", {});
      expect(orders.isError).not.toBe(true);
      expect(orders.text).toContain("order-allowed");
      expect(orders.text).not.toContain("order-bare-id-allowed-car");
      expect(orders.text).not.toContain("order-bare-vehicle-id-allowed-car");
    } finally {
      await closeServer(server);
    }
  });

  it("keeps the restricted client's own profile while stripping another car's data", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/api/1/users/me")) {
          return jsonResponse({
            response: {
              email: "owner@example.com",
              full_name: "Owner",
              note: `also mentions ${BLOCKED_VIN}`,
              other_vehicle: { vin: BLOCKED_VIN, display_name: "2024 Model Y" },
            },
          });
        }
        if (call.url.includes("/api/1/users/region")) {
          return jsonResponse({
            response: {
              region: "na",
              fleet_api_base_url: "https://fleet.test",
              note: `blocked ${BLOCKED_VIN}`,
            },
          });
        }
        if (call.url.includes("/api/1/users/feature_config")) {
          return jsonResponse({
            response: {
              flags: { signaling: true },
              note: `blocked ${BLOCKED_VIN}`,
              vehicles: [
                { vin: ALLOWED_VIN, name: "feature-allowed" },
                { vin: BLOCKED_VIN, name: "feature-blocked" },
              ],
            },
          });
        }
        return allowlistFleetHandler(call);
      },
      restrictedEnv(),
    );
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port, FAMILY_TOKEN);
      const profile = await callTool(address.port, sessionId, "user_me", {});
      expect(profile.isError).not.toBe(true);
      expect(profile.text).toContain("owner@example.com");
      expect(profile.text).toContain("Owner");
      expect(profile.text).not.toContain(BLOCKED_VIN);
      expect(profile.text).not.toMatch(/^\{\s*\}$/);
      expect(profile.text).not.toContain('"response": {}');

      const region = await callTool(address.port, sessionId, "user_region", {});
      expect(region.isError).not.toBe(true);
      expect(region.text).toContain("https://fleet.test");
      expect(region.text).toMatch(/"region":\s*"na"/);
      expect(region.text).not.toContain(BLOCKED_VIN);

      const features = await callTool(address.port, sessionId, "user_feature_config", {});
      expect(features.isError).not.toBe(true);
      expect(features.text).toContain("feature-allowed");
      expect(features.text).toContain("signaling");
      expect(features.text).not.toContain("feature-blocked");
      expect(features.text).not.toContain(BLOCKED_VIN);
    } finally {
      await closeServer(server);
    }
  });

  it("allows a charging invoice found on a later history page", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/api/1/dx/charging/history")) {
          const pageNo = Number(new URL(call.url).searchParams.get("pageNo") ?? "1");
          if (pageNo === 1) {
            return jsonResponse({
              response: Array.from({ length: 50 }, (_, index) => ({
                vin: ALLOWED_VIN,
                sessionId: `history-page1-${index}`,
                contentId: `inv-page1-${index}`,
              })),
              totalResults: 51,
            });
          }
          return jsonResponse({
            response: [{ vin: ALLOWED_VIN, sessionId: "history-page2", contentId: "inv-page2" }],
            totalResults: 51,
          });
        }
        if (call.url.includes("/api/1/dx/charging/invoice/inv-page2")) {
          return new Response("pdf-bytes", { status: 200, headers: { "content-type": "application/pdf" } });
        }
        return allowlistFleetHandler(call);
      },
      {
        MCP_TRANSPORT: "http",
        MCP_AUTH_TOKENS: JSON.stringify([
          {
            id: "family-phone",
            token: FAMILY_TOKEN,
            default_vehicle: ALLOWED_VIN,
            allowed_vehicles: [ALLOWED_VIN],
          },
        ]),
      },
    );
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port, FAMILY_TOKEN);
      const invoice = await callTool(address.port, sessionId, "charging_invoice", { id: "inv-page2" });
      expect(invoice.isError).not.toBe(true);
      expect(invoice.text).toContain("pdf_base64");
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
        { vehicle_id: 201, sessionId: "history-mapped", contentId: "inv-mapped" },
        { vehicle_id: 202, sessionId: "history-id-blocked", contentId: "inv-id-blocked" },
        { id: 999, sessionId: "history-id-unknown", contentId: "inv-id-unknown" },
      ],
      count: 6,
      totalResults: 6,
      summary: { vins: [ALLOWED_VIN, BLOCKED_VIN], sessions: 6 },
    });
  }
  if (call.url.includes("/api/1/dx/charging/sessions")) {
    return jsonResponse({
      response: {
        data: [
          { vin: ALLOWED_VIN, session_id: "session-allowed" },
          { vin: BLOCKED_VIN, session_id: "session-blocked" },
          { session_id: "session-novin" },
          { vehicle_id: 201, session_id: "session-mapped" },
          { vehicle_id: 202, session_id: "session-id-blocked" },
          { id: 999, session_id: "session-id-unknown" },
        ],
        total: 6,
      },
    });
  }
  if (call.url.includes("/api/1/users/orders")) {
    return jsonResponse({
      response: [
        { vin: ALLOWED_VIN, order_id: "order-allowed" },
        { vin: BLOCKED_VIN, order_id: "order-blocked" },
        { vehicle_id: 201, order_id: "order-mapped" },
        { vehicle_id: 202, order_id: "order-id-blocked" },
        { order_id: "order-unattributed" },
      ],
    });
  }
  if (call.url.includes("/api/1/partner_accounts/fleet_telemetry_errors")) {
    return jsonResponse({
      response: [
        { vin: ALLOWED_VIN, error: "telemetry-allowed" },
        { vin: BLOCKED_VIN, error: "telemetry-blocked" },
        { vehicle_id: 201, error: "telemetry-mapped" },
        { vehicle_id: 202, error: "telemetry-id-blocked" },
        { error: "telemetry-unattributed" },
      ],
    });
  }
  if (call.url.includes("/api/1/products")) {
    return jsonResponse({
      response: [
        { vin: ALLOWED_VIN, vehicle_id: 201, id: "product-allowed" },
        { vin: BLOCKED_VIN, vehicle_id: 202, id: "product-blocked" },
        { vehicle_id: 202, id: "product-id-blocked" },
        { energy_site_id: 55, id: "energy-site-allowed", resource_type: "battery" },
      ],
    });
  }
  if (call.url.includes("/api/1/users/me")) {
    return jsonResponse({ response: { email: "owner@example.com", full_name: "Owner" } });
  }
  if (call.url.includes("/api/1/users/feature_config")) {
    return jsonResponse({
      response: {
        flags: { signaling: true },
        vehicles: [
          { vehicle_id: 201, name: "feature-allowed" },
          { vehicle_id: 202, name: "feature-id-blocked" },
          { id: "order-not-a-vehicle", name: "feature-unrelated-id" },
        ],
      },
    });
  }
  if (call.url.includes("/api/1/energy_sites/")) {
    return jsonResponse({ response: { site_name: "home-energy", energy_site_id: 55 } });
  }
  return defaultFleetHandler(call);
}

function restrictedEnv(): Record<string, string> {
  return {
    MCP_TRANSPORT: "http",
    MCP_AUTH_TOKENS: JSON.stringify([
      {
        id: "family-phone",
        token: FAMILY_TOKEN,
        default_vehicle: ALLOWED_VIN,
        allowed_vehicles: [ALLOWED_VIN],
      },
    ]),
  };
}

async function closeServer(server: { close: (cb: (error?: Error) => void) => void }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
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
  token = FAMILY_TOKEN,
): Promise<{ isError: boolean; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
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
