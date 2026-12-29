import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { runOdometerCli } from "../src/odometer-cli.js";
import { SnapshotStore, type VehicleSnapshot } from "../src/snapshot-store.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const VIN_B = "5YJ3E1EA1KF000002";
const WRITER_VINS = [VIN, VIN_B, VIN, VIN_B];
const LIVE_AT_MS = Date.parse("2026-12-29T08:00:00.000Z");
const FETCHED_AT = "2026-12-29T08:00:10.000Z";
const REPO_ROOT = join(import.meta.dirname, "..");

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

function spawnNode(script: string): {
  child: ReturnType<typeof spawn>;
  done: Promise<void>;
} {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`child exited ${code}: ${stderr}`));
    });
  });
  return { child, done };
}

function holdSqliteLock(lockDb: string, readyPath: string): ReturnType<typeof spawn> {
  const script = `
    import { writeFile } from "node:fs/promises";
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(lockDb)});
    db.exec("PRAGMA busy_timeout=5000;");
    db.exec("BEGIN IMMEDIATE;");
    await writeFile(${JSON.stringify(readyPath)}, "ready\\n", { encoding: "utf8", mode: 0o600 });
    setInterval(() => undefined, 1_000);
  `;
  const { child, done } = spawnNode(script);
  void done.catch(() => undefined);
  return child;
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("odometer snapshot lock recovery", () => {
  it("defers the snapshot after one 5s wait when the SQLite lock is held, then catches up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-lock-timeout-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "call-friction.sqlite");
    const readyPath = join(dir, "holder-ready");
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: lockDb,
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [snapshot(VIN, 11111.1)] }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const { runtime } = createTestRuntime(fleetHandler, env);
    runtime.callLog.overrideOdometer(VIN, 1200);
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);

    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runtime.snapshots.load({ persistRewrite: false });
    runtime.snapshots.invalidateOdometer(VIN);
    const started = Date.now();
    await runtime.snapshots.flush();
    const persistError = runtime.snapshots.consumePersistError();
    const elapsed = Date.now() - started;
    stdout.mockRestore();

    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed).toBeLessThan(8_000);
    expect(persistError).toBeInstanceOf(Error);
    expect((persistError as Error).message).toBe("Timed out waiting for the snapshot file lock.");
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200);

    holder.kill("SIGKILL");
    const printed = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const consume = vi.spyOn(runtime.snapshots, "consumePersistError").mockReturnValue(
      new Error("Timed out waiting for the snapshot file lock."),
    );
    await expect(runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"])).rejects.toMatchObject({
      code: "snapshot_deferred",
    });
    const cliPrinted = printed.mock.calls.map((call) => String(call[0])).join("");
    printed.mockRestore();
    consume.mockRestore();
    expect(cliPrinted).toContain("stored_odometer_miles=1200");
    expect(cliPrinted).toContain('{"snapshot":"deferred"}');
    expect(cliPrinted).not.toContain(VIN);

    const catchUp = new SnapshotStore(64, snapPath, lockDb);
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
  }, 20_000);

  it("keeps every successful writer snapshot across 4 writers and 100 rounds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-writer-race-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "call-friction.sqlite");
    const startPath = join(dir, "start");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

    const writers = WRITER_VINS.map((vin, index) => {
      const donePath = join(dir, `done-${index}`);
      const writerSnapshot = snapshot(vin, 1200 + index);
      const script = `
        import { access, readFile, writeFile } from "node:fs/promises";
        import { SnapshotStore } from ${JSON.stringify(join(REPO_ROOT, "src/snapshot-store.ts"))};
        const snapPath = ${JSON.stringify(snapPath)};
        const lockDb = ${JSON.stringify(lockDb)};
        const startPath = ${JSON.stringify(startPath)};
        const donePath = ${JSON.stringify(donePath)};
        const vin = ${JSON.stringify(vin)};
        const writerSnapshot = ${JSON.stringify(writerSnapshot)};
        const deadline = Date.now() + 10_000;
        while (true) {
          try {
            await access(startPath);
            break;
          } catch {
            if (Date.now() > deadline) throw new Error("start file missing");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        for (let round = 0; round < 100; round += 1) {
          const store = new SnapshotStore(64, snapPath, lockDb);
          store.set({
            ...writerSnapshot,
            fetched_at: new Date(Date.parse(writerSnapshot.fetched_at) + round).toISOString(),
          });
          await store.flush();
          const error = store.consumePersistError();
          if (error) throw error;
          const disk = JSON.parse(await readFile(snapPath, "utf8"));
          if (!disk.snapshots.some((item) => item.vin === vin)) {
            throw new Error("successful write missing from disk");
          }
        }
        await writeFile(donePath, "ok\\n", { encoding: "utf8", mode: 0o600 });
      `;
      return { donePath, ...spawnNode(script) };
    });

    await writeFile(startPath, "go\n", { encoding: "utf8", mode: 0o600 });
    await Promise.all(writers.map((writer) => writer.done));
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ vin: string }>;
    };
    expect(disk.snapshots.map((item) => item.vin).sort()).toEqual([VIN, VIN_B]);
    expect((await stat(snapPath)).mode & 0o777).toBe(0o600);
    for (const writer of writers) {
      expect(await readFile(writer.donePath, "utf8")).toBe("ok\n");
    }
  }, 120_000);

  it("recovers the next writer after a holder is killed mid-write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-killed-holder-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "call-friction.sqlite");
    const readyPath = join(dir, "holder-ready");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));

    const store = new SnapshotStore(64, snapPath, lockDb);
    store.set(snapshot(VIN, 1200));
    await store.flush();
    expect(store.consumePersistError()).toBeUndefined();
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ vin: string; odometer_miles: number }>;
    };
    expect(disk.snapshots[0]?.vin).toBe(VIN);
    expect(disk.snapshots[0]?.odometer_miles).toBe(1200);
  }, 15_000);

  it("times out at the 5s bound while a live holder keeps the SQLite lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-live-holder-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "call-friction.sqlite");
    const readyPath = join(dir, "holder-ready");
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);

    const store = new SnapshotStore(64, snapPath, lockDb);
    store.set(snapshot(VIN, 1200));
    const started = Date.now();
    await store.flush();
    const elapsed = Date.now() - started;
    const error = store.consumePersistError();
    const probe = new DatabaseSync(lockDb);
    probe.exec("PRAGMA busy_timeout=0;");
    expect(() => probe.exec("BEGIN IMMEDIATE;")).toThrow(/locked/i);
    probe.close();
    holder.kill("SIGKILL");

    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed).toBeLessThan(8_000);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Timed out waiting for the snapshot file lock.");
  }, 15_000);

  it("keeps answering a tool call while another process holds the lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-event-loop-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "call-friction.sqlite");
    const readyPath = join(dir, "holder-ready");
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: lockDb,
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    const { runtime } = createTestRuntime(fleetHandler, env);
    runtime.callLog.overrideOdometer(VIN, 1200);
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);

    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    runtime.snapshots.set(snapshot(VIN, 1200));
    const started = Date.now();
    const result = await client.callTool({ name: "tesla_status", arguments: {} });
    const toolElapsed = Date.now() - started;
    expect(result.isError).not.toBe(true);
    expect(toolElapsed).toBeLessThan(100);

    const writeStarted = Date.now();
    await runtime.snapshots.flush();
    const writeElapsed = Date.now() - writeStarted;
    const status = runtime.snapshots.snapshotWriteStatus();
    holder.kill("SIGKILL");
    await client.close();
    await server.close();

    expect(writeElapsed).toBeLessThan(8_000);
    expect(status === "written" || status === "deferred").toBe(true);
    if (status === "deferred") {
      expect(writeElapsed).toBeGreaterThanOrEqual(4_500);
    }
  }, 15_000);
});
