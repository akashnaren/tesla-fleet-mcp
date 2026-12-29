import { createHmac } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  CallFrictionLog,
  ODOMETER_RESET_REASON,
  ODOMETER_TIMESTAMP_FUTURE,
  loadOrCreateHashKey,
} from "../src/call-friction-log.js";
import { fetchCachedVehicleData, fetchOnDemandVehicleData } from "../src/live-reads.js";
import { runOdometerCli } from "../src/odometer-cli.js";
import { createRuntime } from "../src/runtime.js";
import { createMockFetch, createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const LIVE_AT_MS = Date.parse("2026-12-29T08:00:00.000Z");
const RESET_AT = new Date("2026-12-29T08:10:00.000Z");
const CACHED_AT_S = 1_735_689_600;

function plentyOfDisk() {
  return { freeBytes: 10 * 1024 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 * 1024 };
}

function fleetHandler(cachedMiles: number | null, cachedTimestamp: number | null) {
  return (call: { url: string }) => {
    if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
      return jsonResponse({
        response: {
          charge_state: { battery_level: 70 },
          vehicle_state: { odometer: 11111.1, locked: true, timestamp: LIVE_AT_MS },
        },
      });
    }
    if (call.url.includes("/vehicle_data_cached")) {
      const vehicleState: Record<string, unknown> = { locked: true };
      if (cachedMiles !== null) {
        vehicleState.odometer = cachedMiles;
      }
      if (cachedTimestamp !== null) {
        vehicleState.timestamp = cachedTimestamp;
      }
      return jsonResponse({
        response: {
          charge_state: { battery_level: 70, timestamp: CACHED_AT_S },
          vehicle_state: vehicleState,
        },
      });
    }
    return defaultFleetHandler(call);
  };
}

describe("odometer reset guards", () => {
  it("drops a Tesla timestamp more than 5 minutes in the future and logs a reason code", async () => {
    const dirError = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-future-"));
    const now = new Date("2026-12-29T08:00:00.000Z");
    const log = new CallFrictionLog(join(dir, "call-friction.sqlite"), () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 20000, "live", now.getTime() + 6 * 60 * 1000);
    expect(log.lastOdometer(VIN)?.miles).toBe(20000);
    const db = new DatabaseSync(join(dir, "call-friction.sqlite"));
    const row = db.prepare(`SELECT data_at FROM last_odometer`).get() as { data_at?: string | null };
    db.close();
    expect(row.data_at ?? null).toBeNull();
    expect(dirError.mock.calls.some((call) => String(call[0]).includes(ODOMETER_TIMESTAMP_FUTURE))).toBe(true);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes(VIN))).toBe(false);
    dirError.mockRestore();
    log.close();
  });

  it("does not let a cached reading without a Tesla timestamp undo a manual correction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-cached-missing-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 20000, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);
    now = new Date("2026-12-29T08:11:00.000Z");
    log.rememberOdometer(VIN, 20000, "cached");
    expect(log.lastOdometer(VIN)?.miles).toBe(1200);
    expect(log.lastOdometer(VIN)?.source).toBe("override");
    log.close();
  });

  it("rejects reset miles that are not a plain decimal and requires --vehicle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-parse-"));
    const { runtime } = createTestRuntime(fleetHandler(9000, CACHED_AT_S), {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_DEFAULT_VEHICLE: VIN,
    });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(runtime, vehicle);
    for (const miles of ["", "0x10", "-1", "NaN", "1e3"]) {
      await expect(
        runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", miles]),
      ).rejects.toMatchObject({ code: "invalid_odometer" });
    }
    await expect(runOdometerCli(runtime, ["reset", "--reset", "--miles", "1200"])).rejects.toMatchObject({
      code: "vehicle_required",
    });
    await expect(runOdometerCli(runtime, ["reset", "--reset", "--vin", VIN, "--miles", "1200"])).rejects.toMatchObject({
      code: "vehicle_required",
    });
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);
    await runOdometerCli(runtime, ["reset", "--reset", `--vehicle=${VIN}`, "--miles=1200.5"]);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200.5);
  });

  it("writes a hashed reset audit row and refuses reset when read-only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-audit-"));
    const tokens = join(dir, "tokens.json");
    const { runtime } = createTestRuntime(fleetHandler(9000, CACHED_AT_S), {
      TESLA_TOKENS_FILE: tokens,
      TESLA_DEFAULT_VEHICLE: VIN,
    });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(runtime, vehicle);
    await runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"]);
    const db = new DatabaseSync(join(dir, "call-friction.sqlite"));
    const row = db.prepare(`SELECT ts, vin_hash, old_miles, new_miles, reason FROM odometer_resets`).get() as {
      ts: string;
      vin_hash: string;
      old_miles: number;
      new_miles: number;
      reason: string;
    };
    db.close();
    const key = loadOrCreateHashKey(join(dir, "call-friction.key"));
    expect(row.vin_hash).toBe(createHmac("sha256", key).update(VIN).digest("hex"));
    expect(row.vin_hash).not.toContain(VIN);
    expect(row.old_miles).toBe(11111.1);
    expect(row.new_miles).toBe(1200);
    expect(row.reason).toBe(ODOMETER_RESET_REASON);
    expect(row.ts.length).toBeGreaterThan(0);

    const readOnly = createTestRuntime(fleetHandler(9000, CACHED_AT_S), {
      TESLA_TOKENS_FILE: join(dir, "readonly-tokens.json"),
      TESLA_DEFAULT_VEHICLE: VIN,
      TESLA_READ_ONLY: "1",
    });
    await expect(
      runOdometerCli(readOnly.runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1300"]),
    ).rejects.toMatchObject({ code: "read_only" });

    const configPath = join(dir, "config.json");
    await writeFile(configPath, `${JSON.stringify({ read_only: true, tokens_file: join(dir, "config-tokens.json") })}\n`, {
      mode: 0o600,
    });
    const fromFile = createRuntime(
      testEnv({
        TESLA_CONFIG_PATH: configPath,
        TESLA_DEFAULT_VEHICLE: VIN,
      }),
      createMockFetch(fleetHandler(9000, CACHED_AT_S)).fetchImpl,
    );
    expect(fromFile.config.readOnly).toBe(true);
    await expect(
      runOdometerCli(fromFile, ["reset", "--reset", "--vehicle", VIN, "--miles", "1300"]),
    ).rejects.toMatchObject({ code: "read_only" });
  });

  it("shows the corrected odometer on the next snapshot read in a running process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-snap-"));
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: join(dir, "snapshots.json"),
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    const server = createTestRuntime(fleetHandler(11111.1, CACHED_AT_S), env);
    const vehicle = (await server.runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(server.runtime, vehicle);
    await fetchCachedVehicleData(server.runtime, vehicle);
    await server.runtime.snapshots.flush();
    expect(server.runtime.snapshots.serve(VIN, server.runtime.config)?.odometer_miles).toBe(11111.1);

    const cli = createTestRuntime(fleetHandler(11111.1, CACHED_AT_S), env);
    await runOdometerCli(cli.runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"]);

    const served = server.runtime.snapshots.serve(VIN, server.runtime.config);
    expect(served?.odometer_miles).toBe(1200);
    expect(server.runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200);
  });
});
