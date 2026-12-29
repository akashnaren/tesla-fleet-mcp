import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runOdometerCli } from "../src/odometer-cli.js";
import { SnapshotStore, type VehicleSnapshot } from "../src/snapshot-store.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const VIN_B = "5YJ3E1EA1KF000002";
const LIVE_AT_MS = Date.parse("2026-12-29T08:00:00.000Z");
const FETCHED_AT = "2026-12-29T08:00:10.000Z";
const REPO_ROOT = join(import.meta.dirname, "..");

function snapshot(vin: string, miles: number): VehicleSnapshot {
  return {
    vin,
    display_name: "Test",
    vehicle_state_summary: "online",
    fetched_at: FETCHED_AT,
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
    odometer_recorded_at: FETCHED_AT,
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

function fleetHandler(call: { url: string }) {
  if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
    return jsonResponse({
      response: {
        charge_state: { battery_level: 70 },
        vehicle_state: { odometer: 11111.1, timestamp: LIVE_AT_MS, locked: true },
      },
    });
  }
  return defaultFleetHandler(call);
}

function runRecoverer(snapPath: string, vin: string, miles: number, startPath: string, donePath: string): Promise<void> {
  const script = `
    import { access, writeFile } from "node:fs/promises";
    import { SnapshotStore } from ${JSON.stringify(join(REPO_ROOT, "src/snapshot-store.ts"))};
    const snapPath = ${JSON.stringify(snapPath)};
    const startPath = ${JSON.stringify(startPath)};
    const donePath = ${JSON.stringify(donePath)};
    const snapshot = ${JSON.stringify(snapshot(vin, miles))};
    const deadline = Date.now() + 10_000;
    while (true) {
      try {
        await access(startPath);
        break;
      } catch {
        if (Date.now() > deadline) {
          throw new Error("start file missing");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const store = new SnapshotStore(64, snapPath);
    store.set(snapshot);
    await store.flush();
    const error = store.consumePersistError();
    if (error) {
      throw error;
    }
    await writeFile(donePath, "ok\\n", { encoding: "utf8", mode: 0o600 });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`recoverer exited ${code}: ${stderr}`));
    });
  });
}

describe("odometer snapshot lock recovery", () => {
  it("says the reset was saved when the snapshot lock times out, then catches up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-lock-timeout-"));
    const snapPath = join(dir, "snapshots.json");
    const lockPath = `${snapPath}.lock`;
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: join(dir, "call-friction.sqlite"),
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [snapshot(VIN, 11111.1)] }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(lockPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });

    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { runtime } = createTestRuntime(fleetHandler, env);
    await runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"]);
    const printed = stdout.mock.calls.map((call) => String(call[0])).join("");
    stdout.mockRestore();

    expect(printed).toContain("stored_odometer_miles=1200");
    expect(printed).toContain("The reset was saved. The snapshot file will catch up on the next snapshot write or restart.");
    expect(printed).not.toContain(VIN);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200);

    const staleDisk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ odometer_miles: number }>;
    };
    expect(staleDisk.snapshots[0]?.odometer_miles).toBe(11111.1);

    await unlink(lockPath);

    const catchUp = new SnapshotStore(64, snapPath);
    catchUp.setOdometerLookup((vin) => runtime.callLog.lastOdometer(vin));
    catchUp.setResetLookup((vin) => runtime.callLog.lastOdometerResetAt(vin));
    await catchUp.load();
    await catchUp.flush();
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ odometer_miles: number; odometer_source: string; vehicle_state: { odometer: number } }>;
    };
    expect(disk.snapshots[0]?.odometer_miles).toBe(1200);
    expect(disk.snapshots[0]?.odometer_source).toBe("overridden");
    expect(disk.snapshots[0]?.vehicle_state.odometer).toBe(1200);
    expect((await stat(snapPath)).mode & 0o777).toBe(0o600);
  }, 15_000);

  it("lets concurrent recoverers take over one stale lock without corrupting the snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-concurrent-recover-"));
    const snapPath = join(dir, "snapshots.json");
    const lockPath = `${snapPath}.lock`;
    const startPath = join(dir, "start");
    const doneA = join(dir, "done-a");
    const doneB = join(dir, "done-b");
    const pid = await deadPid();
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(lockPath, `${pid}\n`, { encoding: "utf8", mode: 0o600 });

    const first = runRecoverer(snapPath, VIN, 1200, startPath, doneA);
    const second = runRecoverer(snapPath, VIN_B, 1300, startPath, doneB);
    await writeFile(startPath, "go\n", { encoding: "utf8", mode: 0o600 });
    await Promise.all([first, second]);

    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ vin: string; odometer_miles: number }>;
    };
    expect(disk.snapshots.map((item) => item.vin).sort()).toEqual([VIN, VIN_B]);
    expect((await stat(snapPath)).mode & 0o777).toBe(0o600);
    await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(`${lockPath}.reclaim`)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(doneA, "utf8")).toBe("ok\n");
    expect(await readFile(doneB, "utf8")).toBe("ok\n");
  }, 15_000);
});
