import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { isCountedLiveRead } from "../src/billed-calls.js";
import { fetchOnDemandVehicleData } from "../src/live-reads.js";
import { createMcpServer } from "../src/mcp/server.js";
import type { Runtime } from "../src/runtime.js";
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
});
