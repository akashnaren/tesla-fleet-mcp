import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  if (call.url.includes("/vehicle_data")) {
    return jsonResponse({
      response: {
        charge_state: { battery_level: 70, timestamp: Date.now() },
        vehicle_state: { odometer: 11111.1, timestamp: Date.now(), locked: true },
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

describe("odometer shutdown and snapshot reads", () => {
  it("finishes a deferred CLI reset after one bounded lock wait", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-cli-single-wait-"));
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
    runtime.snapshots.setLockWait("blocking");
    await runtime.snapshots.load({ persistRewrite: false });
    runtime.snapshots.set(snapshot(VIN, 11111.1));
    await runtime.snapshots.flush();
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    const printed = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const started = Date.now();
    await expect(runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"])).rejects.toMatchObject({
      code: "snapshot_deferred",
    });
    await closeRuntime(runtime);
    const elapsed = Date.now() - started;
    const cliPrinted = printed.mock.calls.map((call) => String(call[0])).join("");
    printed.mockRestore();
    holder.kill("SIGKILL");
    expect(cliPrinted).toContain('{"snapshot":"deferred"}');
    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed).toBeLessThan(8_000);
    const pending = JSON.parse(await readFile(`${snapPath}.pending`, "utf8")) as {
      snapshots: Array<{ vin: string }>;
    };
    expect(pending.snapshots[0]?.vin).toBe(VIN);
  }, 20_000);

  it("writes the pending snapshot within 1s when shutdown finds the lock held", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-shutdown-pending-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    const store = new SnapshotStore(64, snapPath, lockDb);
    await store.load({ persistRewrite: false });
    store.set(snapshot(VIN, 1300));
    const started = Date.now();
    await store.shutdownFlush();
    const elapsed = Date.now() - started;
    holder.kill("SIGKILL");
    expect(elapsed).toBeLessThan(1_500);
    const pending = JSON.parse(await readFile(`${snapPath}.pending`, "utf8")) as {
      snapshots: Array<{ vin: string; odometer_miles: number }>;
    };
    expect(pending.snapshots[0]?.vin).toBe(VIN);
    expect(pending.snapshots[0]?.odometer_miles).toBe(1300);
    expect((await stat(`${snapPath}.pending`)).mode & 0o777).toBe(0o600);
  }, 10_000);

  it("returns a cached snapshot read without waiting on a held write lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-cached-read-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const readyPath = join(dir, "holder-ready");
    const env = {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_SNAPSHOT_FILE: snapPath,
      TESLA_CALL_LOG_FILE: join(dir, "call-friction.sqlite"),
      TESLA_DEFAULT_VEHICLE: VIN,
    };
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [snapshot(VIN, 1200)] }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const { runtime } = createTestRuntime(fleetHandler, env);
    await runtime.snapshots.load();
    const holder = holdSqliteLock(lockDb, readyPath);
    await waitForFile(readyPath, 5_000);
    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const started = Date.now();
    const cached = await client.callTool({ name: "get_vehicle_data_cached", arguments: { vehicle: VIN } });
    const elapsed = Date.now() - started;
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ odometer_miles: number }>;
    };
    holder.kill("SIGKILL");
    await client.close();
    await server.close();
    await closeRuntime(runtime);
    expect(cached.isError).not.toBe(true);
    expect(elapsed).toBeLessThan(1_000);
    expect(disk.snapshots[0]?.odometer_miles).toBe(1200);
    const structured = cached.structuredContent as { snapshot?: string; odometer_miles?: number | null };
    expect(["deferred", "pending_retry"]).toContain(structured.snapshot);
  }, 15_000);

  it("keeps each writer's own value and survives a writer killed mid-run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-writer-kill-"));
    const snapPath = join(dir, "snapshots.json");
    const lockDb = join(dir, "snapshot-lock.sqlite");
    const startPath = join(dir, "start");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const writers = [
      { vin: VIN, miles: 1200 },
      { vin: VIN_B, miles: 1300 },
      { vin: VIN_C, miles: 1400 },
    ].map((writer, index) => {
      const donePath = join(dir, `done-${index}`);
      const script = `
        import { access, readFile, writeFile } from "node:fs/promises";
        import { SnapshotStore } from ${JSON.stringify(join(REPO_ROOT, "src/snapshot-store.ts"))};
        const snapPath = ${JSON.stringify(snapPath)};
        const lockDb = ${JSON.stringify(lockDb)};
        const startPath = ${JSON.stringify(startPath)};
        const donePath = ${JSON.stringify(donePath)};
        const vin = ${JSON.stringify(writer.vin)};
        const miles = ${JSON.stringify(writer.miles)};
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
        for (let round = 0; round < 40; round += 1) {
          const store = new SnapshotStore(64, snapPath, lockDb);
          store.setLockWait("blocking");
          await store.load({ persistRewrite: false });
          const current = store.get(vin);
          store.set({
            vin,
            display_name: "Test",
            vehicle_state_summary: "online",
            fetched_at: new Date(Date.parse(${JSON.stringify(FETCHED_AT)}) + round).toISOString(),
            source: "vehicle_data_cached",
            block_timestamps: { charge_state: null, climate_state: null, gui_settings: null, vehicle_state: null, tpms: null },
            tpms_timestamp: null,
            tpms_last_seen_pressure_time_fl: null,
            tpms_last_seen_pressure_time_fr: null,
            tpms_last_seen_pressure_time_rl: null,
            tpms_last_seen_pressure_time_rr: null,
            charge_state: null,
            climate_state: null,
            gui_settings: null,
            vehicle_state: { odometer: miles },
            locked: true,
            charging_state: null,
            odometer_miles: miles,
            odometer_source: "cached",
            odometer_recorded_at: ${JSON.stringify(FETCHED_AT)},
            error: null,
          });
          await store.flush();
          const disk = JSON.parse(await readFile(snapPath, "utf8"));
          const mine = disk.snapshots.find((item) => item.vin === vin);
          if (!mine || mine.odometer_miles !== miles) {
            throw new Error("writer value missing");
          }
          void current;
        }
        await writeFile(donePath, "ok\\n", { encoding: "utf8", mode: 0o600 });
      `;
      return { donePath, vin: writer.vin, miles: writer.miles, ...spawnNode(script) };
    });
    await writeFile(startPath, "go\n", { encoding: "utf8", mode: 0o600 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const killed = writers[2];
    void killed?.done.catch(() => undefined);
    killed?.child.kill("SIGKILL");
    await Promise.all(writers.slice(0, 2).map((writer) => writer.done));
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ vin: string; odometer_miles: number }>;
    };
    expect(disk.snapshots.find((item) => item.vin === VIN)?.odometer_miles).toBe(1200);
    expect(disk.snapshots.find((item) => item.vin === VIN_B)?.odometer_miles).toBe(1300);
    expect((await stat(snapPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(writers[0]!.donePath, "utf8")).toBe("ok\n");
    expect(await readFile(writers[1]!.donePath, "utf8")).toBe("ok\n");
  }, 60_000);

  it("keeps the on-disk snapshot when a pending replay has the same timestamp", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-pending-same-time-"));
    const snapPath = join(dir, "snapshots.json");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [snapshot(VIN, 1200)] }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(`${snapPath}.pending`, `${JSON.stringify({ snapshots: [snapshot(VIN, 999)] }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const store = new SnapshotStore(64, snapPath, join(dir, "snapshot-lock.sqlite"));
    await store.load();
    await store.flush();
    expect(store.get(VIN)?.odometer_miles).toBe(1200);
    const disk = JSON.parse(await readFile(snapPath, "utf8")) as {
      snapshots: Array<{ odometer_miles: number }>;
    };
    expect(disk.snapshots[0]?.odometer_miles).toBe(1200);
  });
});
