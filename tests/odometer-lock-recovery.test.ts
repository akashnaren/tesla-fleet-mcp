import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { runOdometerCli } from "../src/odometer-cli.js";
import { closeRuntime } from "../src/runtime.js";
import { SnapshotStore, type VehicleSnapshot } from "../src/snapshot-store.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const VIN_B = "5YJ3E1EA1KF000002";
const VIN_C = "5YJ3E1EA1KF000003";
const VIN_D = "5YJ3E1EA1KF000004";
const WRITER_VINS = [VIN, VIN_B, VIN_C, VIN_D];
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
    globalThis.__snapshotLockDb = db;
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
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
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
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const startPath = join(dir, "start");
    const tracePath = join(dir, "lock-trace.log");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(`${snapPath}.lock`, "1\n", { encoding: "utf8", mode: 0o600 });
    await writeFile(tracePath, "", { encoding: "utf8", mode: 0o600 });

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
        const tracePath = ${JSON.stringify(tracePath)};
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
          store.setLockTrace(tracePath);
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
    expect(disk.snapshots.map((item) => item.vin).sort()).toEqual([VIN, VIN_B, VIN_C, VIN_D]);
    expect((await stat(snapPath)).mode & 0o777).toBe(0o600);
    await expect(stat(`${snapPath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    const trace = (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [pid, event, at] = line.split(" ");
        return { pid, event, at: Number(at) };
      });
    const open = new Map<string, number>();
    const intervals: Array<{ pid: string; start: number; end: number }> = [];
    for (const entry of trace) {
      if (entry.event === "enter") {
        expect(open.has(entry.pid)).toBe(false);
        open.set(entry.pid, entry.at);
      } else {
        const start = open.get(entry.pid);
        expect(start).toBeTypeOf("number");
        open.delete(entry.pid);
        intervals.push({ pid: entry.pid, start: start ?? 0, end: entry.at });
      }
    }
    expect(open.size).toBe(0);
    expect(intervals.length).toBeGreaterThan(0);
    for (let i = 0; i < intervals.length; i += 1) {
      for (let j = i + 1; j < intervals.length; j += 1) {
        const left = intervals[i];
        const right = intervals[j];
        if (!left || !right || left.pid === right.pid) {
          continue;
        }
        expect(left.start < right.end && right.start < left.end).toBe(false);
      }
    }
    for (const writer of writers) {
      expect(await readFile(writer.donePath, "utf8")).toBe("ok\n");
    }
  }, 120_000);

  it("recovers the next writer after a holder is killed mid-write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-killed-holder-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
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
    const lockDb = join(dir, "snapshot-lock.sqlite");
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
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: join(dir, "call-friction.sqlite"),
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
    await client.callTool({ name: "tesla_status", arguments: {} });
    const started = Date.now();
    const result = await client.callTool({ name: "tesla_status", arguments: {} });
    const toolElapsed = Date.now() - started;
    expect(result.isError).not.toBe(true);
    expect(toolElapsed).toBeLessThan(250);

    const writeStarted = Date.now();
    await runtime.snapshots.flush();
    const writeElapsed = Date.now() - writeStarted;
    const status = runtime.snapshots.snapshotWriteStatus();
    holder.kill("SIGKILL");
    await client.close();
    await server.close();

    expect(writeElapsed).toBeLessThan(8_000);
    expect(status === "written" || status === "deferred" || status === "pending_retry").toBe(true);
    if (status === "deferred" || status === "pending_retry") {
      expect(writeElapsed).toBeGreaterThanOrEqual(4_500);
    }
  }, 15_000);

  it("persists live odometer and call-log rows while the snapshot lock is held", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-main-db-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const callDb = join(dir, "call-friction.sqlite");
    const readyPath = join(dir, "holder-ready");
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: callDb,
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    const { runtime } = createTestRuntime(fleetHandler, env);
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const live = await client.callTool({ name: "get_vehicle_data", arguments: { vehicle: VIN } });
    const cached = await client.callTool({ name: "get_vehicle_data_cached", arguments: { vehicle: VIN } });
    const status = await client.callTool({ name: "tesla_status", arguments: {} });
    const logged = stderr.mock.calls.map((call) => String(call[0])).join("");
    stderr.mockRestore();
    holder.kill("SIGKILL");
    await client.close();
    await server.close();

    expect(live.isError).not.toBe(true);
    expect(cached.isError).not.toBe(true);
    expect(status.isError).not.toBe(true);
    expect(logged).not.toContain("database is locked");
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);
    const rows = runtime.callLog.listForCaller(10).entries;
    expect(rows.length).toBeGreaterThanOrEqual(3);
  }, 20_000);

  it("retries a deferred snapshot in the background after the lock is released", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-pending-retry-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    const store = new SnapshotStore(64, snapPath, lockDb);
    store.set(snapshot(VIN, 1200));
    await store.flush();
    expect(store.consumePersistError()).toBeInstanceOf(Error);
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
    const deadline = Date.now() + 5_000;
    let diskMiles: number | undefined;
    while (Date.now() < deadline) {
      try {
        const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
          snapshots: Array<{ odometer_miles: number }>;
        };
        diskMiles = disk.snapshots[0]?.odometer_miles;
        if (diskMiles === 1200) {
          break;
        }
      } catch {
        // The background retry has not written the snapshot yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(diskMiles).toBe(1200);
  }, 20_000);

  it("replays a pending snapshot after a graceful restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-pending-restart-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: join(dir, "call-friction.sqlite"),
      TESLA_DEFAULT_VEHICLE: VIN_B,
    };
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const { runtime } = createTestRuntime(fleetHandler, env);
    await runtime.snapshots.load();
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    runtime.snapshots.set(snapshot(VIN_B, 1300));
    await runtime.snapshots.flush();
    expect(runtime.snapshots.consumePersistError()).toBeInstanceOf(Error);
    await closeRuntime(runtime);
    const pending = JSON.parse(await readFile(`${snapPath}.pending`, "utf8")) as {
      snapshots: Array<{ vin: string; odometer_miles: number }>;
    };
    expect(pending.snapshots[0]?.vin).toBe(VIN_B);
    expect((await stat(`${snapPath}.pending`)).mode & 0o777).toBe(0o600);
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));

    const restarted = createTestRuntime(fleetHandler, env).runtime;
    await restarted.snapshots.load();
    await restarted.snapshots.flush();
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ vin: string; odometer_miles: number }>;
    };
    expect(disk.snapshots.some((item) => item.vin === VIN_B && item.odometer_miles === 1300)).toBe(true);
    await closeRuntime(restarted);
  }, 25_000);

  it("lets a newer snapshot supersede a pending older snapshot for the same VIN", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-pending-supersede-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    const store = new SnapshotStore(64, snapPath, lockDb);
    store.set(snapshot(VIN, 1200, "2026-12-29T08:00:10.000Z"));
    await store.flush();
    store.set(snapshot(VIN, 1400, "2026-12-29T08:00:20.000Z"));
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
    const deadline = Date.now() + 8_000;
    let miles: number | undefined;
    while (Date.now() < deadline) {
      await store.flush();
      try {
        const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
          snapshots: Array<{ odometer_miles: number; fetched_at: string }>;
        };
        miles = disk.snapshots[0]?.odometer_miles;
        if (miles === 1400) {
          break;
        }
      } catch {
        // The newer snapshot has not landed yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(miles).toBe(1400);
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ odometer_miles: number }>;
    };
    expect(disk.snapshots[0]?.odometer_miles).not.toBe(1200);
  }, 25_000);

  it("includes snapshot write status on snapshot tool results", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-snapshot-status-"));
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: join(dir, "snapshots.json"),
      TESLA_CALL_LOG_FILE: join(dir, "call-friction.sqlite"),
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    const { runtime } = createTestRuntime(fleetHandler, env);
    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: "get_vehicle_snapshot", arguments: { vehicle: VIN } });
    await client.close();
    await server.close();
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as { snapshot?: string };
    expect(["written", "deferred", "pending_retry"]).toContain(structured.snapshot);
  });

  it("removes only aged snapshot temp files that match the temp-name pattern", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-temp-cleanup-"));
    const snapPath = join(dir, "snapshots.json");
    const oldTemp = `${snapPath}.4242.1000.tmp`;
    const youngTemp = `${snapPath}.4242.2000.tmp`;
    const foreignPattern = `${snapPath}.notes.tmp`;
    const foreignName = join(dir, "other.json.4242.1000.tmp");
    const pending = `${snapPath}.pending`;
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(oldTemp, "old\n", { encoding: "utf8", mode: 0o600 });
    await writeFile(youngTemp, "young\n", { encoding: "utf8", mode: 0o600 });
    await writeFile(foreignPattern, "foreign-pattern\n", { encoding: "utf8", mode: 0o600 });
    await writeFile(foreignName, "foreign-name\n", { encoding: "utf8", mode: 0o600 });
    await writeFile(pending, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const old = new Date(Date.now() - 61_000);
    await utimes(oldTemp, old, old);
    await utimes(foreignName, old, old);
    await utimes(foreignPattern, old, old);
    const store = new SnapshotStore(64, snapPath, join(dir, "snapshot-lock.sqlite"));
    await store.load({ persistRewrite: false });
    const names = await readdir(dir);
    expect(names).not.toContain("snapshots.json.4242.1000.tmp");
    expect(names).toContain("snapshots.json.4242.2000.tmp");
    expect(names).toContain("snapshots.json.notes.tmp");
    expect(names).toContain("other.json.4242.1000.tmp");
    expect(names).toContain("snapshots.json.pending");
    expect(await readFile(youngTemp, "utf8")).toBe("young\n");
  });

  it("reports written, deferred, and pending_retry on workflow snapshot results", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-workflow-snapshot-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: join(dir, "call-friction.sqlite"),
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    const freshHandler = (call: { url: string }) => {
      if (call.url.includes("/vehicle_data")) {
        const now = Date.now();
        return jsonResponse({
          response: {
            charge_state: { battery_level: 70, timestamp: now },
            climate_state: { inside_temp: 21, timestamp: now },
            gui_settings: { gui_distance_units: "mi/hr", timestamp: now },
            vehicle_state: { odometer: 11111.1, locked: true, timestamp: now },
          },
        });
      }
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({ response: [] });
      }
      return defaultFleetHandler(call);
    };
    const { runtime } = createTestRuntime(freshHandler, env);
    await runtime.snapshots.load();
    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const written = await client.callTool({ name: "fleet_summary", arguments: {} });
    expect(written.isError).not.toBe(true);
    expect((written.structuredContent as { snapshot?: string }).snapshot).toBe("written");

    const workflowCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "check_trip_readiness", arguments: { vehicle: VIN, trip_miles: 10 } },
      { name: "check_overnight_readiness", arguments: { vehicle: VIN } },
      { name: "estimate_charge_time", arguments: { vehicle: VIN } },
      { name: "get_charging_summary", arguments: { vehicle: VIN } },
      { name: "prepare_drive", arguments: { vehicle: VIN, dry_run: true } },
      { name: "prepare_for_departure", arguments: { vehicle: VIN, dry_run: true } },
      { name: "secure_vehicle", arguments: { vehicle: VIN, dry_run: true, close_windows: false } },
    ];
    for (const call of workflowCalls) {
      const result = await client.callTool(call);
      expect(result.isError).not.toBe(true);
      expect((result.structuredContent as { snapshot?: string }).snapshot).toBe("written");
    }

    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    const freshAt = Date.now();
    runtime.snapshots.set({
      ...snapshot(VIN, 1500, new Date(freshAt).toISOString()),
      block_timestamps: {
        charge_state: freshAt,
        climate_state: freshAt,
        gui_settings: freshAt,
        vehicle_state: freshAt,
        tpms: null,
      },
    });
    await runtime.snapshots.flush();
    expect(runtime.snapshots.snapshotWriteStatus()).toBe("deferred");
    const deferred = await client.callTool({ name: "fleet_summary", arguments: {} });
    expect(deferred.isError).not.toBe(true);
    expect((deferred.structuredContent as { snapshot?: string }).snapshot).toBe("deferred");

    const retryDeadline = Date.now() + 2_000;
    let pendingStatus: string | undefined;
    while (Date.now() < retryDeadline) {
      pendingStatus = runtime.snapshots.snapshotWriteStatus();
      if (pendingStatus === "pending_retry") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(pendingStatus).toBe("pending_retry");
    const pending = await client.callTool({ name: "check_overnight_readiness", arguments: { vehicle: VIN } });
    expect(pending.isError).not.toBe(true);
    expect((pending.structuredContent as { snapshot?: string }).snapshot).toBe("pending_retry");

    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
    await client.close();
    await server.close();
    await closeRuntime(runtime);
  }, 25_000);
});
