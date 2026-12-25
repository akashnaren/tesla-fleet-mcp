import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMcpClients } from "../src/auth/mcp-clients.js";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore } from "../src/auth/token-store.js";
import { runWithClient } from "../src/client-context.js";
import { loadConfig } from "../src/config.js";
import { fetchOnDemandVehicleData } from "../src/live-reads.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ALL_TOOL_NAMES } from "../src/mcp/tool-catalog.js";
import { getChargingSummary, prepareDrive } from "../src/mcp/workflows.js";
import { SnapshotStore, snapshotFromCachedResponse } from "../src/snapshot-store.js";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import type { McpClientProfile } from "../src/types.js";
import { UsageStore } from "../src/usage-store.js";
import {
  SAMPLE_VEHICLES,
  createMockFetch,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  testEnv,
  type MockCall,
} from "./helpers.js";

const ONLINE_VIN = "5YJ3E1EA1KF000001";
const FAKE_VIN = "5YJ3E1EA0MF000001";

describe("v1.1 tools, persistence, oauth, audit, and quotas", () => {
  afterEach(() => {
    resetAuthRateLimiter();
  });

  it("keeps the original 115 tool names and adds the v1.1 helpers", () => {
    expect(ALL_TOOL_NAMES).toEqual(expect.arrayContaining(["prepare_drive", "get_charging_summary", "get_command_audit_log"]));
    expect(ALL_TOOL_NAMES.length).toBeGreaterThanOrEqual(118);
    expect(new Set(ALL_TOOL_NAMES).size).toBe(ALL_TOOL_NAMES.length);
  });

  it("recovers from a truncated usage file without crashing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-usage-corrupt-"));
    const path = join(dir, "usage.json");
    await writeFile(path, '{"days":{"2026-12-24":{"command":1', "utf8");
    const usage = new UsageStore(path, 5, () => new Date("2026-12-24T08:00:00.000Z"));
    await usage.recordBilled("command");
    const snapshot = await usage.snapshot();
    expect(snapshot.day_counts.command).toBe(1);
    await usage.flush();
    const saved = JSON.parse(await readFile(path, "utf8")) as { days: Record<string, { command: number }> };
    expect(saved.days["2026-12-24"]?.command).toBe(1);
  });

  it("persists snapshots atomically and recovers from corrupt snapshot JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-snap-"));
    const path = join(dir, "snapshots.json");
    const store = new SnapshotStore(64, path);
    const { runtime } = createTestRuntime(cachedHandler);
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    store.set(snapshotFromCachedResponse(vehicle, { response: { charge_state: { battery_level: 64 } } }, new Date()));
    await store.flush();
    const reloaded = new SnapshotStore(64, path);
    await reloaded.load();
    expect(reloaded.get(ONLINE_VIN)?.charge_state).toMatchObject({ battery_level: 64 });

    await writeFile(path, "{not-json", "utf8");
    const recovered = new SnapshotStore(64, path);
    await recovered.load();
    expect(recovered.size()).toBe(0);
  });

  it("exposes oauth refresh health without token material", async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse({
        access_token: "access-token-value",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    );
    const dir = await mkdtemp(join(tmpdir(), "tesla-oauth-health-"));
    const oauth = new OAuthClient(
      loadConfig(testEnv({ TESLA_TOKENS_FILE: join(dir, "tokens.json") })),
      new FileTokenStore(join(dir, "tokens.json")),
      fetchImpl,
    );
    await oauth.getAccessToken();
    const health = oauth.refreshHealth();
    expect(health.last_refresh_at).toBeTruthy();
    expect(health.last_error).toBeNull();
    expect(health.expiry_headroom_ms).toBeGreaterThan(0);
    expect(JSON.stringify(health)).not.toMatch(/access-token-value|refresh-token/);
  });

  it("records last oauth refresh error without leaking secrets", async () => {
    const { fetchImpl } = createMockFetch(() =>
      jsonResponse({ error: "invalid_grant", error_description: "rejected Bearer leaked-access-token" }, 401),
    );
    const oauth = new OAuthClient(
      loadConfig(testEnv()),
      new FileTokenStore(join(tmpdir(), "missing-oauth-health.json")),
      fetchImpl,
    );
    await expect(oauth.refresh()).rejects.toThrow();
    const health = oauth.refreshHealth();
    expect(health.last_error).toMatch(/REDACTED|invalid_grant|refresh/i);
    expect(JSON.stringify(health)).not.toContain("leaked-access-token");
    expect(JSON.stringify(health)).not.toContain("refresh-token-original");
  });

  it("aborts prepare_drive without confirm and never wakes an asleep car", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler);
    const denied = (await prepareDrive(runtime, {
      vin: ONLINE_VIN,
      destination: "1 Example Street",
      trip_miles: 12,
    })) as { ok: boolean; error?: string };
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("confirm_required");
    expect(calls.some((call) => call.url.includes("/command/"))).toBe(false);

    const asleep = (await prepareDrive(runtime, {
      vin: "5YJ3E1EA1KF000002",
      destination: "1 Example Street",
      confirm: true,
    })) as { ok: boolean; error?: string };
    expect(asleep.ok).toBe(false);
    expect(asleep.error).toBe("vehicle_asleep");
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
  });

  it("runs prepare_drive navigation after confirm when the car is online", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler);
    const result = (await prepareDrive(runtime, {
      vin: ONLINE_VIN,
      destination: { lat: 37.4, lon: -122.1 },
      trip_miles: 8,
      precondition_climate: true,
      confirm: true,
    })) as { ok: boolean; executed: Array<{ name: string }>; readiness?: { ready: boolean } };
    expect(result.ok).toBe(true);
    expect(result.executed.map((step) => step.name)).toEqual(
      expect.arrayContaining(["auto_conditioning_start", "navigation_gps_request"]),
    );
    expect(calls.some((call) => call.url.includes("/command/navigation_gps_request"))).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
  });

  it("summarizes charging history with cached charge state and never wakes", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: [
            {
              vin: ONLINE_VIN,
              energy_used: 12.5,
              fees: [{ total_due: 4.2, currency_code: "USD" }],
            },
            {
              vin: ONLINE_VIN,
              energy_used: 7.5,
              fees: [{ total_due: 2.1, currency_code: "USD" }],
            },
          ],
        });
      }
      return cachedHandler(call);
    });
    const summary = (await getChargingSummary(runtime, { vin: ONLINE_VIN })) as {
      session_count: number;
      total_kwh: number;
      billed_cost: number | null;
      battery_level: number | null;
      charging_state: string | null;
      woke_vehicle: boolean;
    };
    expect(summary.session_count).toBe(2);
    expect(summary.total_kwh).toBe(20);
    expect(summary.billed_cost).toBe(6.3);
    expect(summary.battery_level).toBe(72);
    expect(summary.charging_state).toBe("Complete");
    expect(summary.woke_vehicle).toBe(false);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/vehicle_data") && !call.url.includes("cached"))).toBe(false);
  });

  it("parses optional per-client live_read_daily_cap and rejects widening values", () => {
    const clients = loadMcpClients(
      testEnv({
        TESLA_LIVE_READ_DAILY_CAP: "20",
        MCP_AUTH_TOKENS: JSON.stringify([
          { id: "family-phone", token: "family-token-value", live_read_daily_cap: 3 },
        ]),
      }),
    );
    expect(clients[0]?.liveReadDailyCap).toBe(3);
    expect(() =>
      loadMcpClients(
        testEnv({
          TESLA_LIVE_READ_DAILY_CAP: "5",
          MCP_AUTH_TOKENS: JSON.stringify([
            { id: "family-phone", token: "family-token-value", live_read_daily_cap: 9 },
          ]),
        }),
      ),
    ).toThrow(/live_read_daily_cap/);
  });

  it("enforces a tighter per-client live-read cap without raising the global cap", async () => {
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
          return jsonResponse({ response: { charge_state: { battery_level: 70 } } });
        }
        return cachedHandler(call);
      },
      { TESLA_LIVE_READ_DAILY_CAP: "5" },
    );
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    const client: McpClientProfile = {
      id: "family-phone",
      token: "family-token-value",
      defaultVehicle: undefined,
      readOnly: undefined,
      allowSensitiveCommands: undefined,
      allowedVehicles: undefined,
      allowEnergy: undefined,
      blockedCommands: undefined,
      liveReadDailyCap: 1,
    };
    await runWithClient(client, async () => {
      await fetchOnDemandVehicleData(runtime, vehicle);
      const second = (await fetchOnDemandVehicleData(runtime, vehicle)) as { live_skipped_reason?: string };
      expect(second.live_skipped_reason).toBe("daily_cap");
    });
    expect(await runtime.usage.liveReadsToday()).toBe(1);
  });

  it("scopes the command audit log to the calling client unless the caller is admin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-audit-"));
    const { runtime } = createTestRuntime(cachedHandler, {
      TESLA_AUDIT_FILE: join(dir, "audit.jsonl"),
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
    });
    await runtime.audit.load();
    await runtime.audit.record({
      client_id: "family-phone",
      tool: "door_lock",
      vin: FAKE_VIN,
      outcome: "ok",
    });
    await runtime.audit.record({
      client_id: "owner-laptop",
      tool: "charge_start",
      vin: FAKE_VIN,
      outcome: "ok",
    });
    const family: McpClientProfile = {
      id: "family-phone",
      token: "family-token-value",
      defaultVehicle: undefined,
      readOnly: true,
      allowSensitiveCommands: undefined,
      allowedVehicles: [FAKE_VIN],
      allowEnergy: undefined,
      blockedCommands: undefined,
    };
    const owner: McpClientProfile = {
      id: "owner-laptop",
      token: "owner-token-value1",
      defaultVehicle: undefined,
      readOnly: undefined,
      allowSensitiveCommands: undefined,
      allowedVehicles: undefined,
      allowEnergy: undefined,
      blockedCommands: undefined,
    };
    const familyLog = await runWithClient(family, () => runtime.audit.listForCaller());
    expect(familyLog.entries.every((entry) => entry.client_id === "family-phone")).toBe(true);
    expect(familyLog.entries).toHaveLength(1);
    const ownerLog = await runWithClient(owner, () => runtime.audit.listForCaller());
    expect(ownerLog.entries).toHaveLength(2);
    await runtime.audit.flush();
    const raw = await readFile(join(dir, "audit.jsonl"), "utf8");
    expect(raw).not.toMatch(/token|secret|refresh/i);
    expect(raw).toContain(FAKE_VIN.slice(-4));
    expect(raw).not.toContain(FAKE_VIN);
  });

  it("registers cached summary resources and workflow prompts", () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const server = createMcpServer(runtime);
    const resources = Object.keys(
      (server as unknown as { _registeredResources: Record<string, unknown> })._registeredResources ?? {},
    );
    const prompts = Object.keys(
      (server as unknown as { _registeredPrompts: Record<string, unknown> })._registeredPrompts ?? {},
    );
    expect(resources).toEqual(expect.arrayContaining(["tesla://vehicles/summary"]));
    expect(prompts).toEqual(
      expect.arrayContaining(["pre_drive_check", "overnight_security_check", "charging_summary"]),
    );
  });

  it("serves resources/list, prompts/list, and tesla_status oauth health over HTTP", async () => {
    const token = "http-secret-token";
    const { runtime } = createTestRuntime(cachedHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: token,
    });
    runtime.config.port = 0;
    runtime.config.mcpAuthToken = token;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const initialize = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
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
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-session-id": sessionId ?? "",
      };
      const resources = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} }),
      });
      const resourceBody = JSON.parse(await resources.text()) as {
        result?: { resources?: Array<{ uri: string }> };
      };
      expect(resourceBody.result?.resources?.some((item) => item.uri === "tesla://vehicles/summary")).toBe(true);

      const prompts = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "prompts/list", params: {} }),
      });
      const promptBody = JSON.parse(await prompts.text()) as { result?: { prompts?: Array<{ name: string }> } };
      expect(promptBody.result?.prompts?.map((item) => item.name)).toEqual(
        expect.arrayContaining(["pre_drive_check", "overnight_security_check", "charging_summary"]),
      );

      const status = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "tesla_status", arguments: {} },
        }),
      });
      const statusText = await status.text();
      expect(statusText).toMatch(/expiry_headroom_ms|last_refresh_at/);
      expect(statusText).not.toMatch(/access-token-value|refresh-token-rotated|super-secret-client/);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

function cachedHandler(call: MockCall): Response {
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
