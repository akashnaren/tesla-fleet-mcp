import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { billedCallKind } from "../src/billed-calls.js";
import { loadConfig } from "../src/config.js";
import { fetchOnDemandVehicleData, fetchVehicleLocation } from "../src/live-reads.js";
import { pollerIntervalMs, snapshotIsStale } from "../src/poller-schedule.js";
import { snapshotFromCachedResponse } from "../src/snapshot-store.js";
import { UsageStore } from "../src/usage-store.js";
import { assertSafeWebhookUrl, isBlockedAddress } from "../src/webhook.js";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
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

const CACHED_PAYLOAD = {
  response: {
    charge_state: { charging_state: "Charging", battery_level: 72, timestamp: 1_700_000_000_001 },
    climate_state: { inside_temp: 21, timestamp: 1_700_000_000_002 },
    gui_settings: { gui_distance_units: "mi/hr", timestamp: 1_700_000_000_003 },
    vehicle_state: { locked: true, timestamp: 1_700_000_000_004 },
  },
};

describe("cached poller and billed usage", () => {
  it("keeps the poller off by default and treats list plus cached reads as uncharged", async () => {
    const config = loadConfig(testEnv());
    expect(config.pollerEnabled).toBe(false);
    expect(billedCallKind("/api/1/vehicles")).toBeUndefined();
    expect(billedCallKind(`/api/1/vehicles/${ONLINE_VIN}/vehicle_data_cached`)).toBeUndefined();
    expect(billedCallKind(`/api/1/vehicles/${ONLINE_VIN}/vehicle_data`)).toBe("live_vehicle_data");
    expect(billedCallKind(`/api/1/vehicles/${ONLINE_VIN}/command/door_lock`)).toBe("command");
    expect(billedCallKind(`/api/1/vehicles/${ONLINE_VIN}/wake_up`)).toBe("wake");

    const { runtime, calls } = createTestRuntime(cachedFleetHandler);
    await runtime.client.listVehicles();
    await runtime.client.getCachedVehicleData(ONLINE_VIN);
    const usage = await runtime.usage.snapshot();
    expect(usage.day_counts.total).toBe(0);
    expect(usage.live_reads_today).toBe(0);
    expect(calls.some((call) => call.url.includes("/wake_up"))).toBe(false);
  });

  it("polls with one list call plus cached reads and never wakes a car", async () => {
    const { runtime, calls } = createTestRuntime(cachedFleetHandler, { TESLA_POLLER: "1" });
    await grantDadAccess(runtime);
    await runtime.poller.tick();
    const fleetCalls = calls.filter((call) => call.url.startsWith("https://fleet.test/"));
    expect(fleetCalls.filter((call) => isVehicleList(call)).length).toBe(1);
    expect(fleetCalls.filter((call) => call.url.includes("/vehicle_data_cached")).length).toBe(2);
    expect(fleetCalls.some((call) => call.url.includes("/wake_up"))).toBe(false);
    expect(fleetCalls.some((call) => /\/vehicle_data(\?|$)/.test(call.url) && !call.url.includes("vehicle_data_cached"))).toBe(
      false,
    );
    const usage = await runtime.usage.snapshot();
    expect(usage.day_counts).toEqual({ live_vehicle_data: 0, command: 0, wake: 0, total: 0 });
    const snapshot = runtime.snapshots.get(ONLINE_VIN);
    expect(snapshot?.block_timestamps.charge_state).toBe(1_700_000_000_001);
    expect(snapshot?.locked).toBe(true);
    expect(snapshot?.charging_state).toBe("Charging");
  });

  it("counts only live vehicle_data, commands, and wakes as billed", async () => {
    const { runtime } = createTestRuntime(cachedFleetHandler);
    const online = (await runtime.client.listVehicles()).find((vehicle) => vehicle.vin === ONLINE_VIN);
    if (!online) {
      throw new Error("missing online vehicle");
    }
    await fetchOnDemandVehicleData(runtime, online);
    await runtime.client.sendCommand(ONLINE_VIN, "door_lock", {});
    await runtime.client.wakeUp(ONLINE_VIN);
    const usage = await runtime.usage.snapshot();
    expect(usage.day_counts).toEqual({ live_vehicle_data: 1, command: 1, wake: 1, total: 3 });
    expect(usage.month_counts.total).toBe(3);
  });

  it("serves cached data after the daily live-read cap and persists the cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-usage-"));
    const usageFile = join(dir, "usage.json");
    const { runtime } = createTestRuntime(cachedFleetHandler, {
      TESLA_USAGE_FILE: usageFile,
      TESLA_LIVE_READ_DAILY_CAP: "1",
    });
    const online = (await runtime.client.listVehicles()).find((vehicle) => vehicle.vin === ONLINE_VIN);
    if (!online) {
      throw new Error("missing online vehicle");
    }
    await fetchOnDemandVehicleData(runtime, online);
    const second = await fetchOnDemandVehicleData(runtime, online);
    expect(second).toMatchObject({ live_skipped_reason: "daily_cap" });
    const persisted = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(Object.values(persisted.live_reads)[0]).toBe(1);

    const restarted = new UsageStore(usageFile, 1);
    expect(await restarted.canMakeLiveRead()).toBe(false);
  });

  it("does not live-read or wake an asleep car, and handles cached 404 and 412", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data_cached") && call.url.includes(ASLEEP_VIN)) {
        return jsonResponse({ error: "no cached data" }, 404);
      }
      if (call.url.includes("/vehicle_data_cached") && call.url.includes(ONLINE_VIN)) {
        return jsonResponse({ error: "unsupported" }, 412);
      }
      return cachedFleetHandler(call);
    });
    const asleep = (await runtime.client.listVehicles()).find((vehicle) => vehicle.vin === ASLEEP_VIN);
    if (!asleep) {
      throw new Error("missing asleep vehicle");
    }
    await expect(fetchOnDemandVehicleData(runtime, asleep)).rejects.toMatchObject({ code: "cached_data_missing" });
    await expect(runtime.client.getCachedVehicleData(ONLINE_VIN)).rejects.toMatchObject({
      code: "cached_data_unsupported",
    });
    await expect(fetchVehicleLocation(runtime, asleep)).rejects.toMatchObject({ code: "vehicle_offline" });
    expect(calls.some((call) => call.url.includes("/wake_up"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/vehicle_data") && !call.url.includes("cached") && call.url.includes(ASLEEP_VIN))).toBe(
      false,
    );
  });

  it("backs off on 429 using Retry-After and does not loop-retry other 4xx", async () => {
    let cachedHits = 0;
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data_cached")) {
        cachedHits += 1;
        return new Response(JSON.stringify({ error: "slow down" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "12" },
        });
      }
      return cachedFleetHandler(call);
    });
    await runtime.poller.tick();
    expect(cachedHits).toBe(3);
    await runtime.poller.tick();
    expect(cachedHits).toBe(3);

    let notFoundHits = 0;
    const missing = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data_cached")) {
        notFoundHits += 1;
        return jsonResponse({ error: "missing" }, 404);
      }
      return cachedFleetHandler(call);
    });
    await missing.runtime.poller.tick();
    expect(notFoundHits).toBe(1);
  });

  it("uses configurable Pacific cadence and marks snapshots stale after twice the interval", () => {
    const day = new Date("2026-12-23T18:00:00.000Z");
    const night = new Date("2026-12-23T10:00:00.000Z");
    expect(pollerIntervalMs(day, 15 * 60 * 1000, 60 * 60 * 1000)).toBe(15 * 60 * 1000);
    expect(pollerIntervalMs(night, 15 * 60 * 1000, 60 * 60 * 1000)).toBe(60 * 60 * 1000);
    expect(pollerIntervalMs(day, 120_000, 240_000)).toBe(120_000);
    expect(snapshotIsStale(0, 30 * 60 * 1000 + 1, 15 * 60 * 1000)).toBe(true);
    expect(snapshotIsStale(0, 20 * 60 * 1000, 15 * 60 * 1000)).toBe(false);
  });

  it("rejects SSRF-prone webhook targets and keeps tokens out of snapshots", async () => {
    await expect(assertSafeWebhookUrl("http://hooks.example.com/tesla")).rejects.toMatchObject({
      code: "webhook_url_invalid",
    });
    await expect(assertSafeWebhookUrl("https://localhost/hook")).rejects.toMatchObject({
      code: "webhook_url_invalid",
    });
    await expect(
      assertSafeWebhookUrl("https://hooks.example.com/tesla", async () => [{ address: "127.0.0.1" }]),
    ).rejects.toMatchObject({ code: "webhook_url_invalid" });
    await expect(
      assertSafeWebhookUrl("https://hooks.example.com/tesla", async () => [{ address: "1.1.1.1" }]),
    ).resolves.toBeInstanceOf(URL);
    expect(isBlockedAddress("10.0.0.8")).toBe(true);
    expect(isBlockedAddress("1.1.1.1")).toBe(false);

    const snapshot = snapshotFromCachedResponse(
      {
        id: "101",
        vehicle_id: "201",
        vin: ONLINE_VIN,
        display_name: "2023 Model Y",
        state: "online",
        access_type: "OWNER",
        api_version: 71,
      },
      CACHED_PAYLOAD,
      new Date("2026-12-23T18:00:00.000Z"),
    );
    expect(JSON.stringify(snapshot)).not.toMatch(/token|secret|Bearer/i);
  });

  it("filters snapshots through per-client allowed_vehicles", async () => {
    const { runtime } = createTestRuntime(cachedFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKENS: JSON.stringify([
        {
          id: "family-phone",
          token: "family-token-value",
          default_vehicle: ONLINE_VIN,
          allowed_vehicles: [ONLINE_VIN],
        },
      ]),
    });
    runtime.config.port = 0;
    await runtime.poller.tick();
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port, "family-token-value");
      const allowed = await callTool(address.port, sessionId, "get_vehicle_snapshot", { vehicle: ONLINE_VIN });
      expect(allowed.isError).not.toBe(true);
      expect(allowed.text).toContain(ONLINE_VIN);
      const blocked = await callTool(address.port, sessionId, "get_vehicle_snapshot", { vehicle: ASLEEP_VIN });
      expect(blocked.isError).toBe(true);
      expect(blocked.text).toMatch(/not allowed|No vehicle matched|No vehicle found/i);
      const listed = await callTool(address.port, sessionId, "get_vehicle_snapshot", {});
      expect(listed.text).toContain(ONLINE_VIN);
      expect(listed.text).not.toContain(ASLEEP_VIN);
    } finally {
      resetAuthRateLimiter();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

function cachedFleetHandler(call: MockCall): Response {
  if (call.url.includes("/vehicle_data_cached")) {
    return jsonResponse(CACHED_PAYLOAD);
  }
  if (call.url.includes("/vehicle_data")) {
    return jsonResponse({
      response: {
        vin: ONLINE_VIN,
        drive_state: { latitude: 1, longitude: 2 },
        charge_state: { charging_state: "Charging" },
      },
    });
  }
  if (call.url.startsWith("https://fleet.test/api/1/vehicles") && !call.url.includes("/api/1/vehicles/")) {
    return jsonResponse(SAMPLE_VEHICLES);
  }
  return defaultFleetHandler(call);
}

function isVehicleList(call: MockCall): boolean {
  return (
    call.method === "GET" &&
    call.url.startsWith("https://fleet.test/api/1/vehicles") &&
    !call.url.includes("/api/1/vehicles/")
  );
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
        clientInfo: { name: "poller-test", version: "1.0.0" },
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
      authorization: "Bearer family-token-value",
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
