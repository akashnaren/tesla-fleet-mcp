import { describe, expect, it } from "vitest";
import { loadConfig, parseWebhookVehicles } from "../src/config.js";
import { fetchOnDemandVehicleData, fetchVehicleLocation } from "../src/live-reads.js";
import { filterWebhookSnapshots } from "../src/poller.js";
import { snapshotFromCachedResponse } from "../src/snapshot-store.js";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { UsageStore } from "../src/usage-store.js";
import { isBlockedAddress, pinWebhookTarget, postSnapshotWebhook } from "../src/webhook.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  grantDadAccess,
  jsonResponse,
  testEnv,
  type MockCall,
} from "./helpers.js";

const ONLINE_VIN = "7SAYGDEE5PA042427";
const ASLEEP_VIN = "7SAYGDEE1RF152509";
const FAMILY_TOKEN = "family-token-value";

describe("install and publishing readiness", () => {
  it("rejects location endpoint spellings on get_vehicle_data and strips default live location", async () => {
    const { runtime, calls } = createTestRuntime(liveFleetHandler);
    const online = (await runtime.client.listVehicles()).find((vehicle) => vehicle.vin === ONLINE_VIN);
    if (!online) {
      throw new Error("missing online vehicle");
    }

    for (const endpoints of ["location_data", "location-data", "LOCATION_DATA", "drive_state", "driveState", "charge_state;location_data"]) {
      await expect(fetchOnDemandVehicleData(runtime, online, endpoints)).rejects.toMatchObject({
        code: "location_endpoint_forbidden",
      });
    }
    expect(calls.some((call) => call.url.includes("location_data") || call.url.includes("drive_state"))).toBe(false);

    const live = await fetchOnDemandVehicleData(runtime, online);
    expect(JSON.stringify(live)).not.toMatch(/latitude|longitude|drive_state/i);
    expect(JSON.stringify(live)).toContain("Charging");

    const located = await fetchVehicleLocation(runtime, online);
    expect(JSON.stringify(located)).toContain("latitude");
    expect(calls.some((call) => call.url.includes("endpoints=location_data"))).toBe(true);
  });

  it("does not let simultaneous live reads exceed the daily cap", async () => {
    const usage = new UsageStore(undefined, 1);
    const first = usage.tryReserveLiveRead();
    const second = usage.tryReserveLiveRead();
    const reserved = await Promise.all([first, second]);
    expect(reserved.filter(Boolean)).toHaveLength(1);
    expect(await usage.liveReadsToday()).toBe(1);

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { runtime, calls } = createTestRuntime(async (call) => {
      if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
        await gate;
      }
      return liveFleetHandler(call);
    }, { TESLA_LIVE_READ_DAILY_CAP: "1" });
    const online = (await runtime.client.listVehicles()).find((vehicle) => vehicle.vin === ONLINE_VIN);
    if (!online) {
      throw new Error("missing online vehicle");
    }
    const pending = Promise.all([
      fetchOnDemandVehicleData(runtime, online, "charge_state"),
      fetchOnDemandVehicleData(runtime, online, "charge_state"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release?.();
    const results = await pending;
    const liveCalls = calls.filter((call) => call.url.includes("/vehicle_data") && !call.url.includes("cached"));
    expect(liveCalls).toHaveLength(1);
    expect(results.some((result) => JSON.stringify(result).includes("daily_cap"))).toBe(true);
  });

  it("fails closed on an invalid webhook vehicle filter and limits webhook snapshots", () => {
    expect(parseWebhookVehicles(undefined)).toBeUndefined();
    expect(parseWebhookVehicles("")).toBeUndefined();
    expect(() => parseWebhookVehicles("car,")).toThrow(/TESLA_SNAPSHOT_WEBHOOK_VEHICLES/);
    expect(() => loadConfig(testEnv({ TESLA_SNAPSHOT_WEBHOOK_VEHICLES: "," }))).toThrow(/TESLA_SNAPSHOT_WEBHOOK_VEHICLES/);

    const snapshots = [
      snapshotFromCachedResponse(vehicle(ONLINE_VIN, "2023 Model Y"), { response: {} }, new Date()),
      snapshotFromCachedResponse(vehicle(ASLEEP_VIN, "2024 Model Y"), { response: {} }, new Date()),
    ].map((snapshot) => ({ ...snapshot, age_ms: 0, stale: false, cadence_ms: 1 }));
    expect(filterWebhookSnapshots(snapshots, [ONLINE_VIN]).map((item) => item.vin)).toEqual([ONLINE_VIN]);
    expect(filterWebhookSnapshots(snapshots, ["2024 model y"]).map((item) => item.vin)).toEqual([ASLEEP_VIN]);
  });

  it("blocks IPv4-mapped private webhook addresses and pins the checked DNS result", async () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:7f00:1")).toBe(true);
    expect(isBlockedAddress("0:0:0:0:0:ffff:c0a8:1")).toBe(true);
    expect(isBlockedAddress("::ffff:1.1.1.1")).toBe(false);

    await expect(
      pinWebhookTarget("https://hooks.example.com/tesla", async () => [{ address: "::ffff:7f00:1" }]),
    ).rejects.toMatchObject({ code: "webhook_url_invalid" });

    let lookups = 0;
    const pinned = await pinWebhookTarget("https://hooks.example.com/tesla", async () => {
      lookups += 1;
      return [{ address: lookups === 1 ? "1.1.1.1" : "127.0.0.1" }];
    });
    expect(pinned.address).toBe("1.1.1.1");
    expect(pinned.hostname).toBe("hooks.example.com");

    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    await postSnapshotWebhook(
      new URL("https://hooks.example.com/tesla"),
      { event: "ping" },
      fetchImpl,
      1000,
      async () => [{ address: "1.1.1.1" }],
    );
    expect(seen).toEqual(["https://hooks.example.com/tesla"]);
  });

  it("lets a restricted client see only allowed snapshot counts from tesla_status", async () => {
    const { runtime } = createTestRuntime(liveFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKENS: JSON.stringify([
        {
          id: "family-phone",
          token: FAMILY_TOKEN,
          default_vehicle: ONLINE_VIN,
          allowed_vehicles: [ONLINE_VIN],
        },
      ]),
    });
    runtime.config.port = 0;
    await grantDadAccess(runtime);
    await runtime.poller.tick();
    expect(runtime.snapshots.list()).toHaveLength(2);

    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port, FAMILY_TOKEN);
      const status = await callTool(address.port, sessionId, "tesla_status", {});
      expect(status.isError).not.toBe(true);
      expect(status.text).toMatch(/"snapshots":\s*1/);
      expect(status.text).not.toContain(ASLEEP_VIN);
    } finally {
      resetAuthRateLimiter();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

function vehicle(vin: string, displayName: string) {
  return {
    id: vin,
    vehicle_id: vin,
    vin,
    display_name: displayName,
    state: "online",
    access_type: "OWNER",
    api_version: 71,
  };
}

function liveFleetHandler(call: MockCall): Response {
  if (call.url.includes("/vehicle_data_cached")) {
    return jsonResponse({
      response: {
        charge_state: { charging_state: "Charging", battery_level: 72, timestamp: 1 },
        climate_state: { inside_temp: 21, timestamp: 1 },
        gui_settings: { gui_distance_units: "mi/hr", timestamp: 1 },
        vehicle_state: { locked: true, timestamp: 1 },
      },
    });
  }
  if (call.url.includes("/vehicle_data")) {
    return jsonResponse({
      response: {
        vin: ONLINE_VIN,
        drive_state: { latitude: 1, longitude: 2 },
        charge_state: { charging_state: "Charging" },
        location_data: { latitude: 1, longitude: 2 },
      },
    });
  }
  if (call.url.startsWith("https://fleet.test/api/1/vehicles") && !call.url.includes("/api/1/vehicles/")) {
    return jsonResponse(SAMPLE_VEHICLES);
  }
  return defaultFleetHandler(call);
}

async function openSession(port: number, token: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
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
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "readiness-test", version: "1.0.0" },
      },
    }),
  });
  const sessionId = response.headers.get("mcp-session-id");
  if (!sessionId) {
    throw new Error("missing session");
  }
  await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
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
  const payload = (await response.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return {
    isError: payload.result?.isError === true,
    text: payload.result?.content?.[0]?.text ?? JSON.stringify(payload),
  };
}
