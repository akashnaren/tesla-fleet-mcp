import { mkdtemp, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { isCountedLiveRead } from "../src/billed-calls.js";
import { fetchOnDemandVehicleData } from "../src/live-reads.js";
import { createMcpServer } from "../src/mcp/server.js";
import type { Runtime } from "../src/runtime.js";
import { localUsageUsd, stopStreamingWithoutWake, telemetryBudgetFor } from "../src/telemetry-budget.js";
import { handleTelemetryPush } from "../src/telemetry-receiver.js";
import { usageLockPath } from "../src/usage-lock.js";
import { UsageStore } from "../src/usage-store.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const ONLINE = SAMPLE_VEHICLES.response[0];
if (!ONLINE) {
  throw new Error("missing sample vehicle");
}
const ONLINE_VIN = ONLINE.vin;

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

function fleetCalls(calls: MockCall[]): MockCall[] {
  return calls.filter((call) => call.url.startsWith("https://fleet.test/"));
}

const DAYTIME = new Date("2026-07-15T18:00:00.000Z");
const NIGHT = new Date("2026-07-16T06:00:00.000Z");

function unsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function activeTelemetryConfig(): Response {
  return jsonResponse({
    response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
  });
}

function holdUsageLock(usageFile: string): DatabaseSync {
  const db = new DatabaseSync(usageLockPath(usageFile));
  db.exec("PRAGMA busy_timeout=0;");
  db.exec("CREATE TABLE IF NOT EXISTS usage_lock (id INTEGER PRIMARY KEY);");
  db.exec("BEGIN IMMEDIATE;");
  return db;
}

function releaseHeldUsageLock(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK;");
  } catch {
    // The connection may already be closed.
  }
  db.close();
}

function telemetryRequest(vin: string): IncomingMessage {
  return {
    method: "POST",
    headers: { authorization: "Bearer telemetry-secret-token" },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ vin, data: { Soc: 70 } }));
    },
  } as unknown as IncomingMessage;
}

function telemetryResponse(): { res: ServerResponse; status: () => number; body: () => string } {
  let status = 0;
  let body = "";
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string) {
      body = chunk ?? "";
      return res;
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body };
}

describe("live Tesla API read counting", () => {
  it("classifies live reads separately from list and cached vehicle data", () => {
    expect(isCountedLiveRead("GET", "/api/1/vehicles")).toBe(false);
    expect(isCountedLiveRead("GET", `/api/1/vehicles/${ONLINE_VIN}/vehicle_data_cached`)).toBe(false);
    expect(isCountedLiveRead("GET", `/api/1/vehicles/${ONLINE_VIN}/fleet_telemetry_config`)).toBe(true);
    expect(isCountedLiveRead("GET", `/api/1/vehicles/${ONLINE_VIN}/vehicle_data`)).toBe(true);
    expect(isCountedLiveRead("GET", `/api/1/vehicles/${ONLINE_VIN}/nearby_charging_sites`)).toBe(true);
    expect(isCountedLiveRead("POST", "/api/1/vehicles/fleet_status")).toBe(true);
    expect(isCountedLiveRead("POST", `/api/1/vehicles/${ONLINE_VIN}/command/door_lock`)).toBe(false);
    expect(isCountedLiveRead("POST", `/api/1/vehicles/${ONLINE_VIN}/wake_up`)).toBe(false);
  });

  it("counts fleet_telemetry_config_get and other live reads once each", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
    });
    const { call } = await connect(runtime);
    expect((await runtime.usage.snapshot()).live_reads_today).toBe(0);

    const liveReads: Array<{ name: string; args?: Record<string, unknown> }> = [
      { name: "fleet_telemetry_config_get", args: { vehicle: ONLINE_VIN } },
      { name: "nearby_charging_sites", args: { vehicle: ONLINE_VIN } },
      { name: "get_vehicle", args: { vehicle: ONLINE_VIN } },
      { name: "user_me" },
      { name: "mobile_enabled", args: { vehicle: ONLINE_VIN } },
      { name: "fleet_status", args: { vehicle: ONLINE_VIN } },
      { name: "charging_sessions" },
      { name: "energy_products" },
    ];
    for (const [index, tool] of liveReads.entries()) {
      const result = await call(tool.name, tool.args ?? {});
      expect(result.isError, tool.name).toBe(false);
      expect((await runtime.usage.snapshot()).live_reads_today).toBe(index + 1);
    }
    expect(fleetCalls(calls).some((item) => item.url.includes("/wake_up"))).toBe(false);
  });

  it("does not count cached reads, list, or local usage tools", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
    });
    const { call } = await connect(runtime);
    await call("list_vehicles");
    await call("get_vehicle_data_cached", { vehicle: ONLINE_VIN });
    await call("get_api_usage");
    await call("tesla_status");
    expect((await runtime.usage.snapshot()).live_reads_today).toBe(0);
    expect(fleetCalls(calls).some((item) => item.url.includes("/wake_up"))).toBe(false);
    expect(
      fleetCalls(calls).some(
        (item) => item.url.includes("/vehicle_data") && !item.url.includes("vehicle_data_cached"),
      ),
    ).toBe(false);
  });

  it("counts live vehicle_data once when the wrapper already reserved a slot", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
        return jsonResponse({ response: { charge_state: { battery_level: 70 } } });
      }
      return defaultFleetHandler(call);
    });
    const online = (await runtime.client.listVehicles()).find((vehicle) => vehicle.vin === ONLINE_VIN);
    if (!online) {
      throw new Error("missing online vehicle");
    }
    await fetchOnDemandVehicleData(runtime, online);
    expect(await runtime.usage.liveReadsToday()).toBe(1);
  });

  it("counts a 401 refresh retry as one live read", async () => {
    let configGets = 0;
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/fleet_telemetry_config")) {
        configGets += 1;
        if (configGets === 1) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
      }
      return defaultFleetHandler(call);
    }, { TESLA_DEFAULT_VEHICLE: ONLINE_VIN });
    const { call } = await connect(runtime);
    const result = await call("fleet_telemetry_config_get", { vehicle: ONLINE_VIN });
    expect(result.isError).toBe(false);
    expect(configGets).toBe(2);
    expect(await runtime.usage.liveReadsToday()).toBe(1);
  });

  it("persists live-read counts across a new store on the same usage file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-"));
    const usageFile = join(dir, "usage.json");
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_USAGE_FILE: usageFile,
    });
    const { call } = await connect(runtime);
    await call("fleet_telemetry_config_get", { vehicle: ONLINE_VIN });
    await runtime.usage.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(Object.values(saved.live_reads)[0]).toBe(1);

    const restarted = new UsageStore(usageFile, 20);
    expect(await restarted.liveReadsToday()).toBe(1);
  });

  it("keeps concurrent stores from exceeding the daily cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-lock-"));
    const usageFile = join(dir, "usage.json");
    const first = new UsageStore(usageFile, 1);
    const second = new UsageStore(usageFile, 1);
    const reserved = await Promise.all([first.tryReserveLiveRead(), second.tryReserveLiveRead()]);
    expect(reserved.filter(Boolean)).toHaveLength(1);
    expect(await first.liveReadsToday()).toBe(1);
    expect(await second.liveReadsToday()).toBe(1);
  });

  it("blocks a later live read at the cap without waking the car", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_LIVE_READ_DAILY_CAP: "1",
    });
    const { call } = await connect(runtime);
    expect((await call("fleet_telemetry_config_get", { vehicle: ONLINE_VIN })).isError).toBe(false);
    const blocked = await call("user_me");
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toMatch(/live_read_cap|Daily live-read cap/);
    expect(await runtime.usage.liveReadsToday()).toBe(1);
    expect(fleetCalls(calls).some((item) => item.url.includes("/wake_up"))).toBe(false);
    expect(fleetCalls(calls).some((item) => item.url.includes("/users/me"))).toBe(false);
  });

  it("still deletes telemetry config when the automatic stop runs at the live-read cap", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeTelemetryConfig();
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_LIVE_READ_DAILY_CAP: "1",
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: ONLINE_VIN,
    });
    runtime.now = () => DAYTIME;
    const { call } = await connect(runtime);
    expect((await call("user_me")).isError).toBe(false);
    expect(await runtime.usage.liveReadsToday()).toBe(1);
    expect(await stopStreamingWithoutWake(runtime)).toEqual([ONLINE_VIN]);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes("/fleet_telemetry_config"))).toBe(true);
    expect(await runtime.usage.liveReadsToday()).toBe(1);
    expect(fleetCalls(calls).some((item) => item.url.includes("/wake_up"))).toBe(false);
  });

  it("still stops at the cap when the signal or cost budget is exhausted", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeTelemetryConfig();
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_LIVE_READ_DAILY_CAP: "1",
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: ONLINE_VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => DAYTIME;
    const { call } = await connect(runtime);
    expect((await call("user_me")).isError).toBe(false);
    telemetryBudgetFor(runtime).recordObserved(1);
    expect(telemetryBudgetFor(runtime).shouldStopStreaming(await localUsageUsd(runtime))).toBe(true);
    expect(await stopStreamingWithoutWake(runtime)).toEqual([ONLINE_VIN]);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes("/fleet_telemetry_config"))).toBe(true);
  });

  it("closes the receive window without a counted read and still deletes a pending stop at the cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-window-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeTelemetryConfig();
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_LIVE_READ_DAILY_CAP: "1",
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: ONLINE_VIN,
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
    });
    runtime.now = () => DAYTIME;
    const { call } = await connect(runtime);
    expect((await call("user_me")).isError).toBe(false);
    runtime.now = () => NIGHT;
    const closed = telemetryResponse();
    await handleTelemetryPush(runtime, telemetryRequest(ONLINE_VIN), closed.res);
    expect(closed.status()).toBe(503);
    expect(closed.body()).toContain("telemetry_receive_closed");
    expect(calls.some((item) => item.url.includes("/fleet_telemetry_config"))).toBe(false);
    expect(await stopStreamingWithoutWake(runtime)).toEqual([ONLINE_VIN]);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes("/fleet_telemetry_config"))).toBe(true);
  });

  it("does not count a live read when the access token cannot be fetched", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
        return jsonResponse({ error: "invalid_grant" }, 400);
      }
      return defaultFleetHandler(call);
    }, { TESLA_DEFAULT_VEHICLE: ONLINE_VIN });
    const { call } = await connect(runtime);
    const result = await call("user_me");
    expect(result.isError).toBe(true);
    expect(await runtime.usage.liveReadsToday()).toBe(0);
    expect(fleetCalls(calls).some((item) => item.url.includes("/users/me"))).toBe(false);
  });

  it("does not count a live read when the token is missing a required scope", async () => {
    const token = unsignedJwt({ scp: ["openid", "vehicle_device_data"] });
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
        return jsonResponse({
          access_token: token,
          refresh_token: "refresh-token-rotated",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      return defaultFleetHandler(call);
    }, { TESLA_DEFAULT_VEHICLE: ONLINE_VIN });
    const { call } = await connect(runtime);
    const result = await call("charging_history");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("missing_scope");
    expect(await runtime.usage.liveReadsToday()).toBe(0);
    expect(fleetCalls(calls).some((item) => item.url.includes("/dx/charging/"))).toBe(false);
  });

  it("does not count a live read when a 401 refresh fails", async () => {
    let authCalls = 0;
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
        authCalls += 1;
        if (authCalls === 1) {
          return defaultFleetHandler(call);
        }
        return jsonResponse({ error: "invalid_grant" }, 400);
      }
      if (call.url.includes("/users/me")) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return defaultFleetHandler(call);
    }, { TESLA_DEFAULT_VEHICLE: ONLINE_VIN });
    const { call } = await connect(runtime);
    const result = await call("user_me");
    expect(result.isError).toBe(true);
    expect(authCalls).toBeGreaterThan(1);
    expect(fleetCalls(calls).some((item) => item.url.includes("/users/me"))).toBe(true);
    expect(await runtime.usage.liveReadsToday()).toBe(0);
  });

  it("keeps both instances' increments when a stale store flushes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-merge-"));
    const usageFile = join(dir, "usage.json");
    const first = new UsageStore(usageFile, 10);
    const second = new UsageStore(usageFile, 10);
    expect(await first.tryReserveLiveRead()).toBe(true);
    expect(await first.tryReserveLiveRead()).toBe(true);
    expect(await second.tryReserveLiveRead()).toBe(true);
    await first.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(Object.values(saved.live_reads)[0]).toBe(3);
    expect(await first.liveReadsToday()).toBe(3);
    expect(await second.liveReadsToday()).toBe(3);
  });

  it("does not overshoot the cap across two instances", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-overshoot-"));
    const usageFile = join(dir, "usage.json");
    const first = new UsageStore(usageFile, 2);
    const second = new UsageStore(usageFile, 2);
    const reserved = await Promise.all([
      first.tryReserveLiveRead(),
      first.tryReserveLiveRead(),
      second.tryReserveLiveRead(),
      second.tryReserveLiveRead(),
    ]);
    expect(reserved.filter(Boolean)).toHaveLength(2);
    await first.flush();
    await second.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(Object.values(saved.live_reads)[0]).toBe(2);
    expect(await first.liveReadsToday()).toBe(2);
    expect(await second.liveReadsToday()).toBe(2);
  });

  it("refuses a live read when the usage lock times out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-lock-timeout-"));
    const usageFile = join(dir, "usage.json");
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_USAGE_FILE: usageFile,
    });
    const held = holdUsageLock(usageFile);
    try {
      const { call } = await connect(runtime);
      const result = await call("user_me");
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/usage_lock_timeout|Usage file lock timed out/);
      expect(fleetCalls(calls).some((item) => item.url.includes("/users/me"))).toBe(false);
    } finally {
      releaseHeldUsageLock(held);
    }
  }, 15_000);

  it("still deletes telemetry config when the usage lock times out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-stop-lock-"));
    const usageFile = join(dir, "usage.json");
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeTelemetryConfig();
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_USAGE_FILE: usageFile,
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: ONLINE_VIN,
    });
    runtime.now = () => DAYTIME;
    const held = holdUsageLock(usageFile);
    try {
      expect(await stopStreamingWithoutWake(runtime)).toEqual([ONLINE_VIN]);
      expect(calls.some((item) => item.method === "DELETE" && item.url.includes("/fleet_telemetry_config"))).toBe(true);
    } finally {
      releaseHeldUsageLock(held);
    }
  }, 15_000);
});
