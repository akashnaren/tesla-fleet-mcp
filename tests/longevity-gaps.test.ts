import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { stdout } from "node:process";
import { runAuthCli } from "../src/auth/cli.js";
import { DEFAULT_SCOPES, buildAuthorizeUrl } from "../src/auth/oauth.js";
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

  it("exposes Tesla TPMS last-seen fields on the snapshot", () => {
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
    expect(snapshot.tpms_last_seen_pressure_time_fl).toBe(1_700_000_000);
    expect(snapshot.tpms_last_seen_pressure_time_fr).toBe(1_700_000_010);
    expect(snapshot.tpms_last_seen_pressure_time_rl).toBe(1_700_000_020);
    expect(snapshot.tpms_last_seen_pressure_time_rr).toBe(1_700_000_005);
    const served = serveSnapshot(snapshot, config, new Date("2026-12-28T20:00:00.000Z"));
    expect(served.tpms_last_seen_pressure_time_fl).toBe(1_700_000_000);
    expect(served.tpms_last_seen_pressure_time_rr).toBe(1_700_000_005);
  });

  it("serves a non-null snapshot odometer from the last live SQLite value with age", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-e2e-"));
    const now = Date.now();
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70, timestamp: now },
              vehicle_state: { odometer: 23456.7, locked: true, timestamp: now },
            },
          });
        }
        if (call.url.includes("/vehicle_data_cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70, timestamp: now },
              climate_state: { timestamp: now },
              gui_settings: { timestamp: now },
              vehicle_state: { locked: true, timestamp: now },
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
    const { call } = await connect(runtime);
    const snapshot = await call("get_vehicle_snapshot", { vehicle: VIN });
    expect(snapshot.isError).toBe(false);
    const payload = JSON.parse(snapshot.text) as {
      odometer_miles: number | null;
      odometer_source: string | null;
      odometer_recorded_at: string | null;
      odometer_age_ms: number | null;
    };
    expect(payload.odometer_miles).toBe(23456.7);
    expect(payload.odometer_source).toBe("last_live");
    expect(payload.odometer_recorded_at).toBeTruthy();
    expect(payload.odometer_age_ms).toBeGreaterThanOrEqual(0);
    expect(payload.odometer_age_ms).toBeLessThan(10_000);
    const cached = await call("get_vehicle_data_cached", { vehicle: VIN });
    expect(cached.isError).toBe(false);
    expect(cached.text).toContain("23456.7");
    expect(cached.text).toContain("odometer_age_ms");
  });

  it("requests vehicle_charging_cmds on the re-consent authorize URL without printing secrets", async () => {
    expect(DEFAULT_SCOPES.split(" ")).toContain("vehicle_charging_cmds");
    const url = buildAuthorizeUrl({
      clientId: "client-id",
      redirectUri: "http://localhost:8765/callback",
      state: "abc",
    });
    expect(url).toContain("vehicle_charging_cmds");
    expect(url).toContain("prompt_missing_scopes=true");
    expect(url).not.toContain("super-secret-client");

    const chunks: string[] = [];
    const write = stdout.write.bind(stdout);
    stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof stdout.write;
    try {
      const { runtime } = createTestRuntime(() => jsonResponse({}));
      await runAuthCli(runtime, ["url", "--redirect-uri", "http://localhost:8765/callback"]);
    } finally {
      stdout.write = write;
    }
    const text = chunks.join("");
    expect(text).toContain("vehicle_charging_cmds");
    expect(text).toContain("prompt_missing_scopes=true");
    expect(text).not.toContain("super-secret-client");
    expect(text).not.toContain("refresh-token-original");
    expect(TOOL_METADATA.charging_history.tier).toBe("read");
    expect(TOOL_METADATA.charging_history.annotations.readOnlyHint).toBe(true);
    expect(TOOL_METADATA.get_charging_summary.tier).toBe("read");
    expect(TOOL_METADATA.get_charging_summary.annotations.readOnlyHint).toBe(true);
  });
});
