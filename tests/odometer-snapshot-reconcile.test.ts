import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import {
  CallFrictionLog,
  ODOMETER_LIVE_AFTER_RESET_REASON,
  ODOMETER_RESET_LIVE_REJECTED,
} from "../src/call-friction-log.js";
import { fetchCachedVehicleData, fetchOnDemandVehicleData } from "../src/live-reads.js";
import { createMcpServer } from "../src/mcp/server.js";
import { runOdometerCli } from "../src/odometer-cli.js";
import { closeRuntime, createRuntime, type Runtime } from "../src/runtime.js";
import { createMockFetch, createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const LIVE_AT_MS = Date.parse("2026-12-29T08:00:00.000Z");
const RESET_AT = new Date("2026-12-29T08:10:00.000Z");
const CACHED_AFTER_RESET_MS = Date.parse("2026-12-29T08:10:01.000Z");
const LIVE_AFTER_RESET_MS = Date.parse("2026-12-29T08:10:02.000Z");
const EARLY_LIVE_MS = Date.parse("2026-12-29T08:09:00.000Z");

function plentyOfDisk() {
  return { freeBytes: 10 * 1024 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 * 1024 };
}

function markerCount(path: string): number {
  const db = new DatabaseSync(path);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM odometer_reset_markers`).get() as { n?: number };
  db.close();
  return Number(row.n ?? 0);
}

function fleetHandler(options: {
  liveMiles: number;
  liveTimestamp: number | null;
  cachedMiles: number | null;
  cachedTimestamp: number | null;
}) {
  return (call: { url: string }) => {
    if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
      const vehicleState: Record<string, unknown> = { odometer: options.liveMiles, locked: true };
      if (options.liveTimestamp !== null) {
        vehicleState.timestamp = options.liveTimestamp;
      }
      return jsonResponse({
        response: {
          charge_state: { battery_level: 70 },
          vehicle_state: vehicleState,
        },
      });
    }
    if (call.url.includes("/vehicle_data_cached")) {
      const vehicleState: Record<string, unknown> = { locked: true };
      if (options.cachedMiles !== null) {
        vehicleState.odometer = options.cachedMiles;
      }
      if (options.cachedTimestamp !== null) {
        vehicleState.timestamp = options.cachedTimestamp;
      }
      return jsonResponse({
        response: {
          charge_state: { battery_level: 70, timestamp: options.cachedTimestamp ?? CACHED_AFTER_RESET_MS },
          vehicle_state: vehicleState,
        },
      });
    }
    return defaultFleetHandler(call);
  };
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

function vehicleStateOdometer(snapshot: { vehicle_state: unknown } | undefined): unknown {
  const state = snapshot?.vehicle_state;
  if (!state || typeof state !== "object") {
    return undefined;
  }
  return (state as { odometer?: unknown }).odometer;
}

describe("odometer snapshot reconcile after reset", () => {
  it("keeps snapshots equal to SQLite after reset, a higher cached value, and the first live read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-snap-reconcile-"));
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: join(dir, "snapshots.json"),
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    const state = {
      liveMiles: 11111.1,
      liveTimestamp: LIVE_AT_MS as number | null,
      cachedMiles: 11111.1 as number | null,
      cachedTimestamp: LIVE_AT_MS as number | null,
    };
    const server = createTestRuntime(fleetHandler(state), env);
    const vehicle = (await server.runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(server.runtime, vehicle);
    await fetchCachedVehicleData(server.runtime, vehicle);
    await server.runtime.snapshots.flush();
    expect(server.runtime.snapshots.serve(VIN, server.runtime.config)?.odometer_miles).toBe(11111.1);

    const cli = createTestRuntime(fleetHandler(state), env);
    await runOdometerCli(cli.runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"]);
    const afterReset = server.runtime.snapshots.serve(VIN, server.runtime.config);
    expect(afterReset?.odometer_miles).toBe(1200);
    expect(afterReset?.odometer_source).toBe("overridden");
    expect(vehicleStateOdometer(afterReset)).toBe(1200);

    state.cachedMiles = 9200;
    state.cachedTimestamp = Date.now();
    await fetchCachedVehicleData(server.runtime, vehicle);
    expect(server.runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200);
    expect(server.runtime.snapshots.serve(VIN, server.runtime.config)?.odometer_miles).toBe(1200);

    state.liveMiles = 1201;
    state.liveTimestamp = Date.now();
    state.cachedMiles = 1201;
    await fetchOnDemandVehicleData(server.runtime, vehicle);
    expect(server.runtime.callLog.lastOdometer(VIN)?.miles).toBe(1201);
    const afterLive = server.runtime.snapshots.serve(VIN, server.runtime.config);
    expect(afterLive?.odometer_miles).toBe(1201);
    expect(vehicleStateOdometer(afterLive)).toBe(1201);
    await server.runtime.snapshots.flush();
    const disk = JSON.parse(await readFile(join(dir, "snapshots.json"), "utf8")) as {
      snapshots: Array<{ odometer_miles: number; vehicle_state: { odometer: number } }>;
    };
    expect(disk.snapshots[0]?.odometer_miles).toBe(1201);
    expect(disk.snapshots[0]?.vehicle_state.odometer).toBe(1201);

    const { call } = await connect(server.runtime);
    const summary = await call("fleet_summary", {});
    expect(summary.text).toContain("1201");
    expect(summary.text).not.toContain("11111.1");
    expect(summary.text).not.toContain("9200");

    await closeRuntime(server.runtime);
    const restartedFetch = createMockFetch(fleetHandler(state));
    const restarted = createRuntime(testEnv(env), restartedFetch.fetchImpl);
    await restarted.snapshots.load();
    const afterRestart = restarted.snapshots.serve(VIN, restarted.config);
    expect(afterRestart?.odometer_miles).toBe(1201);
    expect(vehicleStateOdometer(afterRestart)).toBe(1201);
    expect(restarted.callLog.lastOdometer(VIN)?.miles).toBe(1201);
    await closeRuntime(restarted);
  });

  it("does not resurrect the pre-reset snapshot odometer after the first live read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-snap-repro-"));
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: join(dir, "snapshots.json"),
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    const state = {
      liveMiles: 11111.1,
      liveTimestamp: LIVE_AT_MS as number | null,
      cachedMiles: 11111.1 as number | null,
      cachedTimestamp: LIVE_AT_MS as number | null,
    };
    const server = createTestRuntime(fleetHandler(state), env);
    const vehicle = (await server.runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(server.runtime, vehicle);
    await fetchCachedVehicleData(server.runtime, vehicle);
    expect(server.runtime.snapshots.serve(VIN, server.runtime.config)?.odometer_miles).toBe(11111.1);

    const cli = createTestRuntime(fleetHandler(state), env);
    await runOdometerCli(cli.runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"]);
    expect(server.runtime.snapshots.serve(VIN, server.runtime.config)?.odometer_miles).toBe(1200);

    state.liveMiles = 1201;
    state.liveTimestamp = Date.now();
    await fetchOnDemandVehicleData(server.runtime, vehicle);
    expect(server.runtime.callLog.lastOdometer(VIN)?.miles).toBe(1201);
    const served = server.runtime.snapshots.serve(VIN, server.runtime.config);
    expect(served?.odometer_miles).toBe(1201);
    expect(vehicleStateOdometer(served)).toBe(1201);
  });

  it("lets the first trusted live read after reset replace a lower value and audit the decrease", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-live-lower-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);
    now = new Date(LIVE_AFTER_RESET_MS);
    log.rememberOdometer(VIN, 1100, "live", LIVE_AFTER_RESET_MS);
    expect(log.lastOdometer(VIN)?.miles).toBe(1100);
    expect(markerCount(path)).toBe(0);
    const db = new DatabaseSync(path);
    const row = db
      .prepare(`SELECT old_miles, new_miles, reason FROM odometer_resets WHERE reason = ?`)
      .get(ODOMETER_LIVE_AFTER_RESET_REASON) as { old_miles: number; new_miles: number; reason: string };
    db.close();
    expect(row.old_miles).toBe(1200);
    expect(row.new_miles).toBe(1100);
    log.close();
  });

  it("keeps the reset marker when the first live timestamp is missing, future, or earlier than the reset", async () => {
    const dirError = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-live-reject-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);

    now = new Date(LIVE_AFTER_RESET_MS);
    log.rememberOdometer(VIN, 1100, "live");
    expect(log.lastOdometer(VIN)?.miles).toBe(1200);
    expect(markerCount(path)).toBe(1);

    log.rememberOdometer(VIN, 1100, "live", now.getTime() + 6 * 60 * 1000);
    expect(log.lastOdometer(VIN)?.miles).toBe(1200);
    expect(markerCount(path)).toBe(1);

    log.rememberOdometer(VIN, 1100, "live", EARLY_LIVE_MS);
    expect(log.lastOdometer(VIN)?.miles).toBe(1200);
    expect(markerCount(path)).toBe(1);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes(ODOMETER_RESET_LIVE_REJECTED))).toBe(true);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes(VIN))).toBe(false);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes("1100"))).toBe(false);
    dirError.mockRestore();
    log.close();
  });

  it("rejects reset miles with leading or trailing whitespace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-miles-space-"));
    const { runtime } = createTestRuntime(fleetHandler({
      liveMiles: 11111.1,
      liveTimestamp: LIVE_AT_MS,
      cachedMiles: 9000,
      cachedTimestamp: LIVE_AT_MS,
    }), {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_DEFAULT_VEHICLE: VIN,
    });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(runtime, vehicle);
    await expect(
      runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", " 1200"]),
    ).rejects.toMatchObject({ code: "invalid_odometer" });
    await expect(
      runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200 "]),
    ).rejects.toMatchObject({ code: "invalid_odometer" });
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);
  });
});
