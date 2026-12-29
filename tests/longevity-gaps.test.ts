import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { fetchCachedVehicleData, fetchOnDemandVehicleData } from "../src/live-reads.js";
import { createMcpServer } from "../src/mcp/server.js";
import { TOOL_METADATA } from "../src/mcp/tool-metadata.js";
import { serveSnapshot, snapshotFromCachedResponse } from "../src/snapshot-store.js";
import { loadConfig } from "../src/config.js";
import type { Runtime } from "../src/runtime.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, testEnv, type MockCall } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";

function unsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

async function connect(runtime: Runtime) {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ text: string }>;
    return { isError: result.isError === true, text: content[0]?.text ?? "" };
  };
  return { call };
}

describe("longevity gaps", () => {
  it("reports data age from the oldest block timestamp and keeps cache-record age separate", async () => {
    const staleTs = Date.now() - 98 * 60_000;
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data_cached")) {
        return jsonResponse({
          response: {
            charge_state: { battery_level: 70, timestamp: staleTs },
            climate_state: { timestamp: staleTs + 1_000 },
            gui_settings: { timestamp: staleTs + 2_000 },
            vehicle_state: { locked: true, timestamp: staleTs + 3_000 },
          },
        });
      }
      return defaultFleetHandler(call);
    });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    const snapshot = await fetchCachedVehicleData(runtime, vehicle);
    expect(snapshot.age_ms).toBeGreaterThan(90 * 60_000);
    expect(snapshot.cache_age_ms).toBeLessThan(5_000);
    expect(snapshot.stale).toBe(true);
    expect(snapshot.block_timestamps.charge_state).toBe(staleTs);
  });

  it("adds a TPMS timestamp from last-seen pressure times", () => {
    const config = loadConfig(testEnv());
    const snapshot = snapshotFromCachedResponse(
      {
        id: "101",
        vehicle_id: "201",
        vin: VIN,
        display_name: "Test",
        state: "online",
        access_type: "OWNER",
        api_version: 71,
      },
      {
        response: {
          vehicle_state: {
            locked: true,
            timestamp: 1_700_000_100_000,
            tpms_last_seen_pressure_time_fl: 1_700_000_000,
            tpms_last_seen_pressure_time_fr: 1_700_000_010,
            tpms_last_seen_pressure_time_rl: 1_700_000_020,
            tpms_last_seen_pressure_time_rr: 1_700_000_005,
          },
        },
      },
      new Date("2026-12-28T20:00:00.000Z"),
    );
    expect(snapshot.tpms_timestamp).toBe(1_700_000_000_000);
    expect(snapshot.block_timestamps.tpms).toBe(1_700_000_000_000);
    const served = serveSnapshot(snapshot, config, new Date("2026-12-28T20:00:00.000Z"));
    expect(served.tpms_timestamp).toBe(1_700_000_000_000);
  });

  it("reuses the last live odometer when cached vehicle_state omits it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-"));
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70 },
              vehicle_state: { odometer: 12345.6, locked: true },
            },
          });
        }
        if (call.url.includes("/vehicle_data_cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70, timestamp: Date.now() },
              vehicle_state: { locked: true, timestamp: Date.now() },
            },
          });
        }
        return defaultFleetHandler(call);
      },
      { TESLA_TOKENS_FILE: join(dir, "tokens.json"), TESLA_DEFAULT_VEHICLE: VIN },
    );
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(runtime, vehicle);
    const cached = await fetchCachedVehicleData(runtime, vehicle);
    expect(cached.odometer_miles).toBe(12345.6);
    expect(cached.odometer_source).toBe("last_live");
    expect(cached.units.odometer_miles).toBe(12345.6);
    const summary = await connect(runtime);
    const fleet = await summary.call("fleet_summary");
    expect(fleet.isError).toBe(false);
    expect(fleet.text).toContain("12345.6");
  });

  it("returns documented errors for empty service_data and unknown visit ids", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/service_data")) {
        return new Response("", { status: 200, headers: { "content-type": "application/json" } });
      }
      if (call.url.includes("/service_history/")) {
        return jsonResponse({ error: "not found" }, 404);
      }
      return defaultFleetHandler(call);
    }, { TESLA_DEFAULT_VEHICLE: VIN });
    const { call } = await connect(runtime);
    const empty = await call("service_data", { vehicle: VIN });
    expect(empty.isError).toBe(true);
    expect(empty.text).toContain("service_data_empty");
    const missing = await call("service_history_visit", { vehicle: VIN, service_visit_id: "12345" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("service_visit_not_found");
  });

  it("returns missing_scope without calling Tesla when the JWT lacks the required scope", async () => {
    const token = unsignedJwt({ scp: ["openid", "vehicle_device_data"] });
    const { runtime, calls } = createTestRuntime(
      (call: MockCall) => {
        if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
          return jsonResponse({
            access_token: token,
            refresh_token: "refresh-token-rotated",
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        return defaultFleetHandler(call);
      },
      { TESLA_DEFAULT_VEHICLE: VIN },
    );
    const { call } = await connect(runtime);
    const specs = await call("vehicle_specs", { vehicle: VIN });
    expect(specs.isError).toBe(true);
    expect(specs.text).toContain("missing_scope");
    expect(specs.text).toContain("vehicle_specs");
    const charging = await call("charging_history", {});
    expect(charging.isError).toBe(true);
    expect(charging.text).toContain("missing_scope");
    expect(charging.text).toContain("vehicle_charging_cmds");
    expect(calls.some((item) => item.url.includes("/specs") || item.url.includes("/dx/charging/"))).toBe(false);
    expect(TOOL_METADATA.vehicle_specs.description).toContain("vehicle_specs");
    expect(TOOL_METADATA.charging_history.description).toContain("vehicle_charging_cmds");
  });
});
