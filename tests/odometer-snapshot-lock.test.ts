import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  CallFrictionLog,
  ODOMETER_LIVE_AFTER_RESET_IMPLAUSIBLE_REASON,
  ODOMETER_LIVE_AFTER_RESET_REASON,
  ODOMETER_RESET_LIVE_IMPLAUSIBLE,
  ODOMETER_RESET_LIVE_MAX_DROP_RATIO,
} from "../src/call-friction-log.js";
import { SnapshotStore, type VehicleSnapshot } from "../src/snapshot-store.js";

const VIN = "5YJ3E1EA1KF000001";
const VIN_B = "5YJ3E1EA1KF000002";
const LIVE_AT_MS = Date.parse("2026-12-29T08:00:00.000Z");
const RESET_AT = new Date("2026-12-29T08:10:00.000Z");
const LIVE_AFTER_RESET_MS = Date.parse("2026-12-29T08:10:02.000Z");
const FETCHED_AT = "2026-12-29T08:00:10.000Z";

function plentyOfDisk() {
  return { freeBytes: 10 * 1024 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 * 1024 };
}

function markerCount(path: string): number {
  const db = new DatabaseSync(path);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM odometer_reset_markers`).get() as { n?: number };
  db.close();
  return Number(row.n ?? 0);
}

function fileMode(path: string): Promise<number> {
  return stat(path).then((info) => info.mode & 0o777);
}

function snapshot(vin: string, miles: number, fetchedAt = FETCHED_AT): VehicleSnapshot {
  return {
    vin,
    display_name: "Test",
    vehicle_state_summary: "online",
    fetched_at: fetchedAt,
    source: "vehicle_data_cached",
    block_timestamps: {
      charge_state: LIVE_AT_MS,
      climate_state: LIVE_AT_MS,
      gui_settings: LIVE_AT_MS,
      vehicle_state: LIVE_AT_MS,
      tpms: null,
    },
    tpms_timestamp: null,
    tpms_last_seen_pressure_time_fl: null,
    tpms_last_seen_pressure_time_fr: null,
    tpms_last_seen_pressure_time_rl: null,
    tpms_last_seen_pressure_time_rr: null,
    charge_state: { battery_level: 70 },
    climate_state: null,
    gui_settings: null,
    vehicle_state: { odometer: miles, locked: true },
    locked: true,
    charging_state: null,
    odometer_miles: miles,
    odometer_source: "cached",
    odometer_recorded_at: fetchedAt,
    error: null,
  };
}

function deadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", () => {
      if (typeof child.pid !== "number") {
        reject(new Error("missing child pid"));
        return;
      }
      resolve(child.pid);
    });
  });
}

describe("odometer snapshot lock and first-live guards", () => {
  it("rewrites a stale snapshot file at startup after reconciliation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-startup-rewrite-"));
    const dbPath = join(dir, "call-friction.sqlite");
    const snapPath = join(dir, "snapshots.json");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(dbPath, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [snapshot(VIN, 11111.1)] }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    const store = new SnapshotStore(64, snapPath);
    store.setOdometerLookup((vin) => log.lastOdometer(vin));
    store.setResetLookup((vin) => log.lastOdometerResetAt(vin));
    await store.load();
    await store.flush();

    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ odometer_miles: number; odometer_source: string; vehicle_state: { odometer: number } }>;
    };
    expect(disk.snapshots[0]?.odometer_miles).toBe(1200);
    expect(disk.snapshots[0]?.odometer_source).toBe("overridden");
    expect(disk.snapshots[0]?.vehicle_state.odometer).toBe(1200);
    expect(await fileMode(snapPath)).toBe(0o600);
    log.close();
  });

  it("serializes snapshot writes across processes and keeps mode 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-snap-lock-"));
    const snapPath = join(dir, "snapshots.json");
    const first = new SnapshotStore(64, snapPath);
    const second = new SnapshotStore(64, snapPath);
    first.set(snapshot(VIN, 1200));
    second.set(snapshot(VIN_B, 1300));
    await Promise.all([first.flush(), second.flush()]);

    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ vin: string; odometer_miles: number }>;
    };
    const vins = disk.snapshots.map((item) => item.vin).sort();
    expect(vins).toEqual([VIN, VIN_B]);
    expect(await fileMode(snapPath)).toBe(0o600);
  });

  it("steals a snapshot lock left by a crashed process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-stale-lock-"));
    const snapPath = join(dir, "snapshots.json");
    const lockPath = `${snapPath}.lock`;
    const pid = await deadPid();
    await writeFile(lockPath, `${pid}\n`, { encoding: "utf8", mode: 0o600 });

    const store = new SnapshotStore(64, snapPath);
    store.set(snapshot(VIN, 1200));
    await store.flush();

    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ odometer_miles: number }>;
    };
    expect(disk.snapshots[0]?.odometer_miles).toBe(1200);
    expect(await fileMode(snapPath)).toBe(0o600);
    await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a first live reading of 0 or a drop beyond 10% of the reset value", async () => {
    expect(ODOMETER_RESET_LIVE_MAX_DROP_RATIO).toBe(0.1);
    const dirError = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-live-implausible-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);

    now = new Date(LIVE_AFTER_RESET_MS);
    log.rememberOdometer(VIN, 0, "live", LIVE_AFTER_RESET_MS);
    expect(log.lastOdometer(VIN)?.miles).toBe(1200);
    expect(markerCount(path)).toBe(1);

    log.rememberOdometer(VIN, 1079, "live", LIVE_AFTER_RESET_MS);
    expect(log.lastOdometer(VIN)?.miles).toBe(1200);
    expect(markerCount(path)).toBe(1);

    const db = new DatabaseSync(path);
    const rows = db
      .prepare(`SELECT old_miles, new_miles, reason FROM odometer_resets WHERE reason = ? ORDER BY id`)
      .all(ODOMETER_LIVE_AFTER_RESET_IMPLAUSIBLE_REASON) as Array<{
      old_miles: number;
      new_miles: number;
      reason: string;
    }>;
    db.close();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.old_miles).toBe(1200);
    expect(rows[0]?.new_miles).toBe(0);
    expect(rows[1]?.new_miles).toBe(1079);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes(ODOMETER_RESET_LIVE_IMPLAUSIBLE))).toBe(true);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes(VIN))).toBe(false);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes("1200"))).toBe(false);
    expect(dirError.mock.calls.some((call) => String(call[0]).includes("1079"))).toBe(false);
    dirError.mockRestore();
    log.close();
  });

  it("accepts a first live drop of 10% or less and writes audit, value, and marker clear together", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-live-txn-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);
    now = new Date(LIVE_AFTER_RESET_MS);
    log.rememberOdometer(VIN, 1080, "live", LIVE_AFTER_RESET_MS);
    expect(log.lastOdometer(VIN)?.miles).toBe(1080);
    expect(markerCount(path)).toBe(0);
    const db = new DatabaseSync(path);
    const row = db
      .prepare(`SELECT old_miles, new_miles, reason FROM odometer_resets WHERE reason = ?`)
      .get(ODOMETER_LIVE_AFTER_RESET_REASON) as { old_miles: number; new_miles: number; reason: string };
    db.close();
    expect(row.old_miles).toBe(1200);
    expect(row.new_miles).toBe(1080);
    log.close();
  });

  it("rolls back the first live write when the marker clear fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-live-rollback-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);

    const triggerDb = new DatabaseSync(path);
    triggerDb.exec(`CREATE TRIGGER fail_marker_clear BEFORE DELETE ON odometer_reset_markers
      BEGIN
        SELECT RAISE(ABORT, 'forced');
      END;`);
    triggerDb.close();

    now = new Date(LIVE_AFTER_RESET_MS);
    log.rememberOdometer(VIN, 1100, "live", LIVE_AFTER_RESET_MS);
    expect(log.lastOdometer(VIN)?.miles).toBe(1200);
    expect(markerCount(path)).toBe(1);
    const db = new DatabaseSync(path);
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM odometer_resets WHERE reason = ?`)
      .get(ODOMETER_LIVE_AFTER_RESET_REASON) as { n?: number };
    db.close();
    expect(Number(row.n ?? 0)).toBe(0);
    log.close();
  });
});
