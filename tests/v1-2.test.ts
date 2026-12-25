import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { OAuthClient } from "../src/auth/oauth.js";
import { FileTokenStore, MemoryTokenStore } from "../src/auth/token-store.js";
import { loadConfig } from "../src/config.js";
import { ensureFreshSnapshot } from "../src/live-reads.js";
import { executeVehicleCommand } from "../src/mcp/command-exec.js";
import { createMcpServer } from "../src/mcp/server.js";
import { prepareForDeparture, waitUntilVehicleOnline } from "../src/mcp/workflows.js";
import { closeRuntime, type Runtime } from "../src/runtime.js";
import { snapshotFromCachedResponse } from "../src/snapshot-store.js";
import { TeslaHttp } from "../src/tesla/http.js";
import { UsageStore } from "../src/usage-store.js";
import { AuditLog } from "../src/audit-log.js";
import type { VehicleSummary } from "../src/types.js";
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
const ASLEEP_VIN = "5YJ3E1EA1KF000002";

describe("v1.2 latency, reliability, and scalability", () => {
  it("keeps identity cached after a command and skips GET /vehicles for a warm VIN", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler);
    await runtime.client.listVehicles();
    const resolved = await runtime.client.resolveVehicle(ONLINE_VIN);
    expect(resolved.vin).toBe(ONLINE_VIN);
    await runtime.client.sendCommand(ONLINE_VIN, "door_lock", {});
    await runtime.client.resolveVehicle(ONLINE_VIN);
    expect(listCalls(calls)).toHaveLength(1);
  });

  it("checks state with one fresh list on wake_up and updates it in place", async () => {
    let state = "asleep";
    const { runtime, calls } = createTestRuntime((call) => {
      if (isVehicleList(call)) {
        return jsonResponse({
          response: SAMPLE_VEHICLES.response.map((vehicle) =>
            vehicle.vin === ASLEEP_VIN ? { ...vehicle, state } : vehicle,
          ),
        });
      }
      if (call.url.endsWith("/wake_up")) {
        state = "online";
        return jsonResponse({ response: { result: true, state: "online" } });
      }
      return defaultFleetHandler(call);
    });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ASLEEP_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    calls.length = 0;
    const result = (await executeVehicleCommand(runtime, vehicle, "wake_up", { confirm: true })) as {
      skipped?: boolean;
    };
    expect(result.skipped).not.toBe(true);
    expect(runtime.client.peekVehicle(ASLEEP_VIN)?.state).toBe("online");
    expect(listCalls(calls)).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith("/wake_up"))).toHaveLength(1);
  });

  it("coalesces concurrent listVehicles and vehicle_data_cached calls", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let listHits = 0;
    let cachedHits = 0;
    const { runtime } = createTestRuntime(async (call) => {
      if (isVehicleList(call)) {
        listHits += 1;
        await gate;
        return jsonResponse(SAMPLE_VEHICLES);
      }
      if (call.url.includes("/vehicle_data_cached")) {
        cachedHits += 1;
        await gate;
        return jsonResponse({ response: { charge_state: { battery_level: 70 } } });
      }
      return defaultFleetHandler(call);
    });
    const lists = Promise.all([runtime.client.listVehicles(), runtime.client.listVehicles(), runtime.client.listVehicles()]);
    const cached = Promise.all([
      runtime.client.getCachedVehicleData(ONLINE_VIN),
      runtime.client.getCachedVehicleData(ONLINE_VIN),
    ]);
    release?.();
    await lists;
    await cached;
    expect(listHits).toBe(1);
    expect(cachedHits).toBe(1);
  });

  it("retries a coalesced 401 list without deadlocking", async () => {
    let fleetCalls = 0;
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
        return jsonResponse({
          access_token: fleetCalls === 0 ? "access-token-value" : "access-token-retried",
          refresh_token: "refresh-token-rotated",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (isVehicleList(call)) {
        fleetCalls += 1;
        if (fleetCalls === 1) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        return jsonResponse(SAMPLE_VEHICLES);
      }
      return defaultFleetHandler(call);
    });
    const [first, second] = await Promise.all([runtime.client.listVehicles(), runtime.client.listVehicles()]);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect(calls.filter((call) => call.url.includes("/oauth2/v3/token")).length).toBeGreaterThanOrEqual(1);
  });

  it("sends door_lock without a cached round trip when no local snapshot exists", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler);
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    const result = (await executeVehicleCommand(runtime, vehicle, "door_lock", { confirm: true })) as {
      skipped?: boolean;
    };
    expect(result.skipped).not.toBe(true);
    expect(calls.some((call) => call.url.includes("/vehicle_data_cached"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/command/door_lock"))).toBe(true);
  });

  it("does not fetch cached data for a stale pre-command snapshot", async () => {
    const staleTs = Date.now() - 10 * 60_000;
    const { runtime, calls } = createTestRuntime(cachedHandler);
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    runtime.snapshots.set(
      snapshotFromCachedResponse(
        vehicle,
        {
          response: {
            charge_state: { charging_state: "Complete", timestamp: staleTs },
            vehicle_state: { locked: true, timestamp: staleTs },
          },
        },
        new Date(staleTs),
      ),
    );
    await executeVehicleCommand(runtime, vehicle, "door_lock", { confirm: true });
    expect(calls.some((call) => call.url.includes("/vehicle_data_cached"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/command/door_lock"))).toBe(true);
  });

  it("still refuses actuate_trunk intent when local trunk state is unknown", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await expect(
      executeVehicleCommand(runtime, vehicle, "actuate_trunk", {
        confirm: true,
        which_trunk: "rear",
        intent: "open",
      }),
    ).rejects.toMatchObject({ code: "trunk_state_unknown" });
    expect(calls.some((call) => call.url.includes("/command/actuate_trunk"))).toBe(false);
    expect(calls.filter((call) => call.url.includes("/vehicle_data_cached"))).toHaveLength(1);
  });

  it.each([
    ["rear", "open", { rt: 0 }],
    ["front", "open", { ft: 0 }],
  ])("falls back to vehicle_data_cached for actuate_trunk %s intent", async (which, intent, trunkFields) => {
    const { runtime, calls } = createTestRuntime(trunkHandler(trunkFields), { TESLA_POLLER: "0" });
    const vehicle = await onlineVehicle(runtime);
    const result = (await executeVehicleCommand(runtime, vehicle, "actuate_trunk", {
      confirm: true,
      which_trunk: which,
      intent,
    })) as { skipped?: boolean };
    expect(result.skipped).not.toBe(true);
    expect(calls.filter((call) => call.url.includes("/vehicle_data_cached"))).toHaveLength(1);
    expect(calls.filter((call) => call.url.includes("/command/actuate_trunk"))).toHaveLength(1);
  });

  it("refreshes a stale local snapshot from cache before acting on trunk intent", async () => {
    const staleTs = Date.now() - 10 * 60_000;
    const { runtime, calls } = createTestRuntime(trunkHandler({ rt: 1 }));
    const vehicle = await onlineVehicle(runtime);
    runtime.snapshots.set(
      snapshotFromCachedResponse(
        vehicle,
        { response: { vehicle_state: { rt: 0, timestamp: staleTs } } },
        new Date(staleTs),
      ),
    );
    const result = await executeVehicleCommand(runtime, vehicle, "actuate_trunk", {
      confirm: true,
      which_trunk: "rear",
      intent: "open",
    });
    expect(result).toMatchObject({ skipped: true, reason: "already_open" });
    expect(calls.filter((call) => call.url.includes("/vehicle_data_cached"))).toHaveLength(1);
    expect(calls.some((call) => call.url.includes("/command/actuate_trunk"))).toBe(false);
  });

  it("keeps lock, unlock, and charge pre-command checks zero-network", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const vehicle = await onlineVehicle(runtime);
    calls.length = 0;
    for (const name of ["door_lock", "door_unlock", "charge_start", "charge_stop"]) {
      await executeVehicleCommand(runtime, vehicle, name, { confirm: true });
    }
    expect(calls.map((call) => call.url.split("/command/")[1])).toEqual([
      "door_lock",
      "door_unlock",
      "charge_start",
      "charge_stop",
    ]);
  });

  it("wakes a sleeping car even when the cached state says online", async () => {
    let state = "online";
    const { runtime, calls } = createTestRuntime((call) => (isVehicleList(call) ? vehicleList(state) : defaultFleetHandler(call)));
    const vehicle = await onlineVehicle(runtime);
    state = "asleep";
    calls.length = 0;
    const result = (await executeVehicleCommand(runtime, vehicle, "wake_up", { confirm: true })) as {
      skipped?: boolean;
    };
    expect(result.skipped).not.toBe(true);
    expect(listCalls(calls)).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith("/wake_up"))).toHaveLength(1);
  });

  it.each(["cold", "warm"])("makes exactly one fresh list for the wake_up tool with a %s cache", async (cache) => {
    let state = "online";
    const { runtime, calls } = createTestRuntime((call) => (isVehicleList(call) ? vehicleList(state) : defaultFleetHandler(call)));
    if (cache === "warm") {
      await runtime.client.listVehicles();
    }
    state = "asleep";
    calls.length = 0;
    const client = new Client({ name: "wake-test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(runtime);
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      await client.callTool({ name: "wake_up", arguments: { vehicle: ONLINE_VIN, confirm: true } });
    } finally {
      await client.close();
      await server.close();
    }
    expect(listCalls(calls)).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith("/wake_up"))).toHaveLength(1);
  });

  it("plans a workflow wake_up from fresh state, not a cached online", async () => {
    let state = "online";
    const { runtime, calls } = createTestRuntime((call) => {
      if (isVehicleList(call)) {
        return vehicleList(state);
      }
      if (call.url.endsWith("/wake_up")) {
        return jsonResponse({ response: { result: true, state: "online" } });
      }
      return cachedHandler(call);
    });
    await runtime.client.listVehicles();
    state = "asleep";
    calls.length = 0;
    await prepareForDeparture(runtime, {
      vin: ONLINE_VIN,
      precondition_climate: true,
      wake_if_asleep: true,
      confirm: true,
    });
    expect(listCalls(calls)).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith("/wake_up"))).toHaveLength(1);
  });

  it.each([
    [false, "Tesla API request timed out for GET /api/1/vehicles"],
    [true, "Tesla proxy request timed out."],
  ])("names the upstream in timeout errors (proxy: %s)", async (useProxy, message) => {
    const stalled = createHttpServer(() => undefined);
    await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", () => resolve()));
    const address = stalled.address();
    if (!address || typeof address === "string") {
      throw new Error("server failed to bind");
    }
    const http = new TeslaHttp(fetch, { timeoutMs: 40 });
    try {
      await expect(
        http.request(
          { method: "GET", path: "/api/1/vehicles", token: "access-token-value", baseUrl: `http://127.0.0.1:${address.port}` },
          useProxy,
        ),
      ).rejects.toMatchObject({ code: "tesla_timeout", message });
    } finally {
      http.close();
      stalled.closeAllConnections();
      await new Promise<void>((resolve) => stalled.close(() => resolve()));
    }
  });

  it("retries a failed background usage and audit write without new writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-retry-"));
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "not a directory");
    const usage = new UsageStore(join(blocker, "usage.json"), 20);
    const audit = new AuditLog(join(blocker, "audit.jsonl"));
    await usage.recordBilled("command");
    await audit.record({ tool: "door_lock", vin: ONLINE_VIN, outcome: "ok" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await rm(blocker);
    await waitFor(() => existsSync(join(blocker, "usage.json")) && existsSync(join(blocker, "audit.jsonl")));
  });

  it("keeps unsaved data after a failed flush and writes it on the next one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-flush-fail-"));
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "not a directory");
    const audit = new AuditLog(join(blocker, "audit.jsonl"));
    await audit.record({ tool: "door_lock", vin: ONLINE_VIN, outcome: "ok" });
    await expect(audit.flush()).rejects.toThrow();
    await rm(blocker);
    await audit.flush();
    expect((await readFile(join(blocker, "audit.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
  });

  it("polls vehicle state after wake_up inside a compound workflow", async () => {
    let state = "asleep";
    let polls = 0;
    const { runtime, calls } = createTestRuntime((call) => {
      if (isVehicleList(call)) {
        polls += 1;
        if (polls > 1) {
          state = "online";
        }
        return jsonResponse({
          response: SAMPLE_VEHICLES.response.map((vehicle) =>
            vehicle.vin === ASLEEP_VIN ? { ...vehicle, state } : vehicle,
          ),
        });
      }
      if (call.url.endsWith("/wake_up")) {
        return jsonResponse({ response: { result: true, state: "asleep" } });
      }
      return cachedHandler(call);
    });
    const result = (await prepareForDeparture(runtime, {
      vin: ASLEEP_VIN,
      precondition_climate: true,
      wake_if_asleep: true,
      confirm: true,
    })) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(true);
    expect(calls.some((call) => call.url.includes("/command/auto_conditioning_start"))).toBe(true);
  });

  it("times out wake-wait when the vehicle never comes online", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (isVehicleList(call)) {
        return jsonResponse({
          response: SAMPLE_VEHICLES.response.map((vehicle) =>
            vehicle.vin === ASLEEP_VIN ? { ...vehicle, state: "asleep" } : vehicle,
          ),
        });
      }
      return defaultFleetHandler(call);
    });
    await expect(
      waitUntilVehicleOnline(runtime, ASLEEP_VIN, { response: { state: "asleep" } }, {
        intervalMs: 10,
        deadlineMs: 40,
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "vehicle_offline" });
  });

  it("narrows live vehicle_data fallbacks to snapshot endpoints", async () => {
    const staleTs = Date.now() - 10 * 60_000;
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
        return jsonResponse({
          response: {
            charge_state: { battery_level: 72, timestamp: Date.now() },
            climate_state: { timestamp: Date.now() },
            vehicle_state: { locked: true, timestamp: Date.now() },
          },
        });
      }
      if (call.url.includes("/vehicle_data_cached")) {
        return jsonResponse({
          response: {
            charge_state: { battery_level: 10, timestamp: staleTs },
            climate_state: { timestamp: staleTs },
            vehicle_state: { locked: true, timestamp: staleTs },
          },
        });
      }
      return cachedHandler(call);
    });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await ensureFreshSnapshot(runtime, vehicle, { allowLive: true });
    const live = calls.find((call) => call.url.includes("/vehicle_data") && !call.url.includes("cached"));
    expect(live?.url).toContain("endpoints=");
    expect(live?.url).toContain("charge_state");
    expect(live?.url).not.toContain("location_data");
  });

  it("builds a keep-alive proxy agent and closes it cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-keepalive-"));
    const keyFile = join(dir, "tls-key.pem");
    const certFile = join(dir, "tls-cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ]);
    const proxy = createServer(
      { key: await readFile(keyFile), cert: await readFile(certFile) },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ response: { result: true } }));
      },
    );
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const address = proxy.address();
    if (!address || typeof address === "string") {
      throw new Error("proxy failed to bind");
    }
    const http = new TeslaHttp(fetch, { caFile: certFile });
    try {
      await http.request(
        {
          method: "POST",
          path: "/api/1/vehicles/5YJ3E1EA1KF000001/command/door_lock",
          body: {},
          token: "access-token-value",
          baseUrl: `https://127.0.0.1:${address.port}`,
        },
        true,
      );
      expect(http.proxyAgentConfig()).toMatchObject({ keepAlive: true, maxSockets: 16 });
    } finally {
      http.close();
      await new Promise<void>((resolve, reject) => {
        proxy.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("coalesces usage and audit persistence and flush restores durability", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-async-store-"));
    const usagePath = join(dir, "usage.json");
    const auditPath = join(dir, "audit.jsonl");
    const usage = new UsageStore(usagePath, 20, () => new Date("2026-12-24T08:00:00.000Z"));
    const audit = new AuditLog(auditPath);
    await Promise.all([
      usage.recordBilled("command"),
      usage.recordBilled("wake"),
      usage.tryReserveLiveRead(),
      audit.record({ tool: "door_lock", vin: ONLINE_VIN, outcome: "ok" }),
      audit.record({ tool: "charge_start", vin: ONLINE_VIN, outcome: "ok" }),
    ]);
    expect((await usage.snapshot()).day_counts.total).toBe(2);
    await usage.flush();
    await audit.flush();
    const saved = JSON.parse(await readFile(usagePath, "utf8")) as { days: Record<string, { total: number }> };
    expect(saved.days["2026-12-24"]?.total).toBe(2);
    const raw = await readFile(auditPath, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(2);
  });

  it("refreshes oauth in the background and caches partner tokens", async () => {
    const tokensFile = join(await mkdtemp(join(tmpdir(), "tesla-proactive-")), "tokens.json");
    const store = new FileTokenStore(tokensFile);
    await store.save({
      access_token: "access-token-soon",
      refresh_token: "refresh-token-original",
      expires_at: Date.now() + 4 * 60_000,
      token_type: "Bearer",
    });
    let refreshCalls = 0;
    let partnerCalls = 0;
    const { fetchImpl } = createMockFetch((call) => {
      if (call.body.includes("grant_type=client_credentials")) {
        partnerCalls += 1;
        return jsonResponse({
          access_token: "partner-token-value",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      refreshCalls += 1;
      return jsonResponse({
        access_token: "access-token-refreshed",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });
    const oauth = new OAuthClient(loadConfig(testEnv({ TESLA_TOKENS_FILE: tokensFile })), store, fetchImpl);
    await expect(oauth.getAccessToken()).resolves.toBe("access-token-soon");
    oauth.startBackgroundRefresh();
    await waitFor(() => refreshCalls >= 1);
    await oauth.waitForIdle();
    await expect(oauth.getAccessToken()).resolves.toBe("access-token-refreshed");
    oauth.stopBackgroundRefresh();

    const partnerOauth = new OAuthClient(
      loadConfig(testEnv()),
      new MemoryTokenStore(),
      fetchImpl,
    );
    await expect(partnerOauth.partnerToken()).resolves.toBe("partner-token-value");
    await expect(partnerOauth.partnerToken()).resolves.toBe("partner-token-value");
    expect(partnerCalls).toBe(1);
  });

  it("records command latency without putting secrets in status", async () => {
    const { runtime } = createTestRuntime(cachedHandler);
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await executeVehicleCommand(runtime, vehicle, "flash_lights", { confirm: true });
    const latency = runtime.latency.snapshot().last;
    expect(latency?.tool).toBe("flash_lights");
    expect(latency?.total_ms).toBeGreaterThanOrEqual(0);
    const status = await runtime.client.status();
    expect(JSON.stringify(status)).not.toMatch(/access-token|refresh-token|super-secret/);
    await closeRuntime(runtime);
  });
});

function isVehicleList(call: MockCall): boolean {
  return (
    call.url.startsWith("https://fleet.test/api/1/vehicles") &&
    call.method === "GET" &&
    !call.url.includes("/api/1/vehicles/")
  );
}

function listCalls(calls: MockCall[]): MockCall[] {
  return calls.filter(isVehicleList);
}

function vehicleList(state: string): Response {
  return jsonResponse({
    response: SAMPLE_VEHICLES.response.map((vehicle) => (vehicle.vin === ONLINE_VIN ? { ...vehicle, state } : vehicle)),
  });
}

function trunkHandler(trunkFields: Record<string, number>) {
  return (call: MockCall): Response =>
    call.url.includes("/vehicle_data_cached")
      ? jsonResponse({ response: { vehicle_state: { ...trunkFields, timestamp: Date.now() } } })
      : defaultFleetHandler(call);
}

async function onlineVehicle(runtime: Runtime): Promise<VehicleSummary> {
  const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
  if (!vehicle) {
    throw new Error("missing vehicle");
  }
  return vehicle;
}

function cachedHandler(call: MockCall) {
  if (call.url.includes("/vehicle_data_cached")) {
    return jsonResponse({
      response: {
        charge_state: { charging_state: "Complete", battery_level: 72, timestamp: Date.now() },
        climate_state: { timestamp: Date.now() },
        vehicle_state: { locked: true, timestamp: Date.now() },
      },
    });
  }
  return defaultFleetHandler(call);
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 2000) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
