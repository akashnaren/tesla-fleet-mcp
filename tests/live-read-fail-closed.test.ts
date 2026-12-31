import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../src/mcp/server.js";
import type { Runtime } from "../src/runtime.js";
import { stopStreamingWithoutWake } from "../src/telemetry-budget.js";
import { usageLockPath } from "../src/usage-lock.js";
import { UsageStore } from "../src/usage-store.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const ONLINE = SAMPLE_VEHICLES.response[0];
if (!ONLINE) {
  throw new Error("missing sample vehicle");
}
const ONLINE_VIN = ONLINE.vin;
const DAYTIME = new Date("2026-07-15T18:00:00.000Z");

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

function fleetCalls(calls: MockCall[]): MockCall[] {
  return calls.filter((call) => call.url.startsWith("https://fleet.test/"));
}

function legacy44UsageFile(options: {
  liveReads?: Record<string, number>;
  clientLiveReads?: Record<string, Record<string, number>>;
  days?: Record<string, { live_vehicle_data: number; command: number; wake: number; total: number }>;
  months?: Record<string, { live_vehicle_data: number; command: number; wake: number; total: number }>;
} = {}) {
  return {
    days: options.days ?? {},
    months: options.months ?? {},
    live_reads: options.liveReads ?? {},
    client_live_reads: options.clientLiveReads ?? {},
  };
}

function unsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function activeTelemetryConfig(): Response {
  return jsonResponse({
    response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
  });
}

async function breakUsageLock(usageFile: string): Promise<void> {
  await mkdir(usageLockPath(usageFile));
}

describe("live-read cap fail-closed paths", () => {
  it("refuses both instances when the usage lock fails for a reason other than timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-lock-fail-"));
    const usageFile = join(dir, "usage.json");
    await breakUsageLock(usageFile);
    const first = new UsageStore(usageFile, 1);
    const second = new UsageStore(usageFile, 1);
    await expect(first.tryReserveLiveRead()).rejects.toMatchObject({ code: "usage_lock_failed" });
    await expect(second.tryReserveLiveRead()).rejects.toMatchObject({ code: "usage_lock_failed" });
  });

  it("does not let a background usage retry overwrite a newer live-read count", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-retry-merge-"));
    const usageFile = join(dir, "usage.json");
    const first = new UsageStore(usageFile, 10);
    const second = new UsageStore(usageFile, 10);
    expect(await first.tryReserveLiveRead()).toBe(true);
    expect(await first.tryReserveLiveRead()).toBe(true);
    await first.flush();
    await rm(usageFile);
    await mkdir(usageFile);
    await first.recordBilled("command");
    await rm(usageFile, { recursive: true });
    await writeFile(usageFile, `${JSON.stringify(legacy44UsageFile({ liveReads: { [new Date().toISOString().slice(0, 10)]: 2 } }), null, 2)}\n`);
    expect(await second.tryReserveLiveRead()).toBe(true);
    await second.flush();
    await first.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(Object.values(saved.live_reads)[0]).toBe(3);
  });

  it("rebuilds live-read counts from a truncated usage file when live_reads is still readable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-salvage-"));
    const usageFile = join(dir, "usage.json");
    const day = new Date().toISOString().slice(0, 10);
    await writeFile(usageFile, `{"live_reads":{"${day}":2},"days":{`, "utf8");
    const usage = new UsageStore(usageFile, 2);
    expect(await usage.tryReserveLiveRead()).toBe(false);
    expect(await usage.liveReadsToday()).toBe(2);
  });

  it("fails closed for the rest of the UTC day when a corrupt usage file cannot be rebuilt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-corrupt-"));
    const usageFile = join(dir, "usage.json");
    await writeFile(usageFile, "[]\n", "utf8");
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(false);
    await usage.flush();
    const restarted = new UsageStore(usageFile, 5);
    expect(await restarted.tryReserveLiveRead()).toBe(false);
    expect(await restarted.canMakeLiveRead()).toBe(false);
  });

  it("still deletes telemetry config when the usage file is corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-stop-corrupt-"));
    const usageFile = join(dir, "usage.json");
    await writeFile(usageFile, "{not-json", "utf8");
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeTelemetryConfig();
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_USAGE_FILE: usageFile,
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: ONLINE_VIN,
    });
    runtime.now = () => DAYTIME;
    expect(await stopStreamingWithoutWake(runtime)).toEqual([ONLINE_VIN]);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes("/fleet_telemetry_config"))).toBe(true);
  });

  it("still deletes telemetry config when the usage lock fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-stop-lock-fail-"));
    const usageFile = join(dir, "usage.json");
    await breakUsageLock(usageFile);
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeTelemetryConfig();
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_DEFAULT_VEHICLE: ONLINE_VIN,
      TESLA_USAGE_FILE: usageFile,
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: ONLINE_VIN,
    });
    runtime.now = () => DAYTIME;
    expect(await stopStreamingWithoutWake(runtime)).toEqual([ONLINE_VIN]);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes("/fleet_telemetry_config"))).toBe(true);
  });

  it("releases quota when a 401 refresh succeeds and the retry then fails a scope check", async () => {
    let authCalls = 0;
    const scoped = unsignedJwt({ scp: ["openid", "vehicle_device_data", "vehicle_charging_cmds"] });
    const unscoped = unsignedJwt({ scp: ["openid", "vehicle_device_data"] });
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
        authCalls += 1;
        return jsonResponse({
          access_token: authCalls === 1 ? scoped : unscoped,
          refresh_token: "refresh-token-rotated",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (call.url.includes("/dx/charging/")) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return defaultFleetHandler(call);
    }, { TESLA_DEFAULT_VEHICLE: ONLINE_VIN });
    const { call } = await connect(runtime);
    const result = await call("charging_history");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("missing_scope");
    expect(fleetCalls(calls).some((item) => item.url.includes("/dx/charging/"))).toBe(true);
    expect(await runtime.usage.liveReadsToday()).toBe(0);
  });

  it("releases a reservation after a lock timeout on release", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-release-timeout-"));
    const usageFile = join(dir, "usage.json");
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    const held = new DatabaseSync(usageLockPath(usageFile));
    held.exec("PRAGMA busy_timeout=0;");
    held.exec("CREATE TABLE IF NOT EXISTS usage_lock (id INTEGER PRIMARY KEY);");
    held.exec("BEGIN IMMEDIATE;");
    try {
      await usage.releaseLiveRead();
    } finally {
      try {
        held.exec("ROLLBACK;");
      } catch {
        // The connection may already be closed.
      }
      held.close();
    }
    await usage.flush();
    expect(await usage.liveReadsToday()).toBe(0);
  }, 15_000);

  it("does not restore a live-read count another instance already released", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-stale-flush-"));
    const usageFile = join(dir, "usage.json");
    const first = new UsageStore(usageFile, 10);
    const second = new UsageStore(usageFile, 10);
    expect(await first.tryReserveLiveRead()).toBe(true);
    expect(await first.tryReserveLiveRead()).toBe(true);
    expect(await first.tryReserveLiveRead()).toBe(true);
    await first.flush();
    expect(await second.liveReadsToday()).toBe(3);
    await second.releaseLiveRead();
    await first.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(Object.values(saved.live_reads)[0]).toBe(2);
    expect(await first.liveReadsToday()).toBe(2);
  });

  it("refuses a live read when the usage file is an empty object", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-empty-object-"));
    const usageFile = join(dir, "usage.json");
    await writeFile(usageFile, "{}\n", "utf8");
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(false);
    expect(await usage.canMakeLiveRead()).toBe(false);
  });

  it("rejects a negative live-read count as corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-negative-"));
    const usageFile = join(dir, "usage.json");
    const day = new Date().toISOString().slice(0, 10);
    await writeFile(
      usageFile,
      `${JSON.stringify({ schema: 1, ...legacy44UsageFile({ liveReads: { [day]: -1 } }) }, null, 2)}\n`,
    );
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(false);
  });

  it("blocks the day when today's count is a string and yesterday is intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-string-count-"));
    const usageFile = join(dir, "usage.json");
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await writeFile(
      usageFile,
      `${JSON.stringify({
        schema: 1,
        days: {},
        months: {},
        live_reads: { [yesterday]: 4, [today]: "3" },
        client_live_reads: {},
      }, null, 2)}\n`,
    );
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(false);
  });

  it("keeps an in-memory count of 3 when a damaged file shows 1 and never saves 2", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-raise-only-"));
    const usageFile = join(dir, "usage.json");
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    await usage.flush();
    const day = new Date().toISOString().slice(0, 10);
    await writeFile(
      usageFile,
      `{"schema":1,"days":{},"months":{},"live_reads":{"${day}":1},"client_live_reads":{},"days":{`,
      "utf8",
    );
    expect(await usage.liveReadsToday()).toBe(3);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    await usage.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(saved.live_reads[day]).toBe(4);
    expect(saved.live_reads[day]).not.toBe(2);
  });

  it("keeps a damaged file blocked when it already had a day block", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-damaged-block-"));
    const usageFile = join(dir, "usage.json");
    const day = new Date().toISOString().slice(0, 10);
    await writeFile(
      usageFile,
      `{"schema":1,"days":{},"months":{},"live_reads":{"${day}":1},"client_live_reads":{},"live_read_fail_closed_day":"${day}","days":{`,
      "utf8",
    );
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(false);
    await usage.flush();
    const restarted = new UsageStore(usageFile, 5);
    expect(await restarted.tryReserveLiveRead()).toBe(false);
  });

  it("preserves per-client counts through rebuild and blocks unparseable per-client data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-client-rebuild-"));
    const usageFile = join(dir, "usage.json");
    const day = new Date().toISOString().slice(0, 10);
    await writeFile(
      usageFile,
      `${JSON.stringify({
        schema: 1,
        ...legacy44UsageFile({
          liveReads: { [day]: 1 },
          clientLiveReads: { [day]: { "client-a": 1 } },
        }),
      }, null, 2)}\n`,
    );
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead("client-a", 1)).toBe(false);
    expect(await usage.tryReserveLiveRead("client-b", 1)).toBe(true);

    await writeFile(
      usageFile,
      `{"schema":1,"days":{},"months":{},"live_reads":{"${day}":2},"client_live_reads":{"${day}":{"client-a":`,
      "utf8",
    );
    const blocked = new UsageStore(usageFile, 5);
    expect(await blocked.tryReserveLiveRead("client-b", 1)).toBe(false);
  });

  it("does not lose an unsaved count when a write fails and the lock is broken", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-write-lock-"));
    const usageFile = join(dir, "usage.json");
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    await usage.flush();
    await rm(usageFile);
    await mkdir(usageFile);
    expect(await usage.tryReserveLiveRead()).toBe(false);
    await rm(usageLockPath(usageFile), { force: true });
    await breakUsageLock(usageFile);
    await expect(usage.tryReserveLiveRead()).rejects.toMatchObject({ code: "usage_lock_failed" });
    await rm(usageFile, { recursive: true });
    await rm(usageLockPath(usageFile), { recursive: true, force: true });
    await usage.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(Object.values(saved.live_reads)[0]).toBe(1);
  });

  it("applies a deferred release to the UTC day it was taken", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-release-midnight-"));
    const usageFile = join(dir, "usage.json");
    let now = new Date("2026-12-30T23:00:00.000Z");
    const usage = new UsageStore(usageFile, 5, () => now);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    const held = new DatabaseSync(usageLockPath(usageFile));
    held.exec("PRAGMA busy_timeout=0;");
    held.exec("CREATE TABLE IF NOT EXISTS usage_lock (id INTEGER PRIMARY KEY);");
    held.exec("BEGIN IMMEDIATE;");
    try {
      await usage.releaseLiveRead();
    } finally {
      try {
        held.exec("ROLLBACK;");
      } catch {
        // The connection may already be closed.
      }
      held.close();
    }
    now = new Date("2026-12-31T00:00:00.000Z");
    await usage.flush();
    expect(await usage.liveReadsToday()).toBe(0);
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as { live_reads: Record<string, number> };
    expect(saved.live_reads["2026-12-30"]).toBe(0);
    expect(saved.live_reads["2026-12-31"] ?? 0).toBe(0);
  }, 15_000);

  it("does not keep a read-only corruption block after the next UTC day", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-corrupt-midnight-"));
    const usageFile = join(dir, "usage.json");
    let now = new Date("2026-12-30T23:00:00.000Z");
    await writeFile(usageFile, "{}\n", "utf8");
    const usage = new UsageStore(usageFile, 5, () => now);
    expect(await usage.canMakeLiveRead()).toBe(false);
    now = new Date("2026-12-31T00:00:00.000Z");
    await writeFile(
      usageFile,
      `${JSON.stringify({ schema: 1, ...legacy44UsageFile() }, null, 2)}\n`,
    );
    expect(await usage.canMakeLiveRead()).toBe(true);
  });

  it("starts at zero when the usage file is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-absent-"));
    const usage = new UsageStore(join(dir, "usage.json"), 5);
    expect(await usage.canMakeLiveRead()).toBe(true);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    expect(await usage.liveReadsToday()).toBe(1);
  });

  it("migrates a #44 usage file, preserves counts, and does not block the day", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-migrate-44-"));
    const usageFile = join(dir, "usage.json");
    const day = "2026-12-24";
    const month = "2026-12";
    const legacy = legacy44UsageFile({
      days: { [day]: { live_vehicle_data: 1, command: 2, wake: 0, total: 3 } },
      months: { [month]: { live_vehicle_data: 1, command: 2, wake: 0, total: 3 } },
      liveReads: { [day]: 3, "2026-12-23": 2 },
      clientLiveReads: { [day]: { "client-a": 2 } },
    });
    await writeFile(usageFile, `${JSON.stringify(legacy, null, 2)}\n`);
    const usage = new UsageStore(usageFile, 5, () => new Date("2026-12-24T08:00:00.000Z"));
    expect(await usage.canMakeLiveRead()).toBe(true);
    expect(await usage.liveReadsToday()).toBe(3);
    expect(await usage.tryReserveLiveRead("client-a", 5)).toBe(true);
    await usage.flush();
    const saved = JSON.parse(await readFile(usageFile, "utf8")) as {
      schema: number;
      live_reads: Record<string, number>;
      client_live_reads: Record<string, Record<string, number>>;
      days: Record<string, { command: number }>;
      live_read_fail_closed_day?: string;
    };
    expect(saved.schema).toBe(1);
    expect(saved.live_reads[day]).toBe(4);
    expect(saved.live_reads["2026-12-23"]).toBe(2);
    expect(saved.client_live_reads[day]?.["client-a"]).toBe(3);
    expect(saved.days[day]?.command).toBe(2);
    expect(saved.live_read_fail_closed_day).toBeUndefined();
  });

  it("treats an unmarked empty object as corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-unmarked-empty-"));
    const usageFile = join(dir, "usage.json");
    await writeFile(usageFile, "{}\n", "utf8");
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(false);
  });

  it("treats a legacy-looking file with one bad field as corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-legacy-bad-"));
    const usageFile = join(dir, "usage.json");
    const day = new Date().toISOString().slice(0, 10);
    await writeFile(
      usageFile,
      `${JSON.stringify({
        ...legacy44UsageFile({ liveReads: { [day]: 2 } }),
        live_reads: { [day]: "2" },
      }, null, 2)}\n`,
    );
    const usage = new UsageStore(usageFile, 5);
    expect(await usage.tryReserveLiveRead()).toBe(false);
  });

  it("migrates a #44 usage file only once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-live-read-migrate-once-"));
    const usageFile = join(dir, "usage.json");
    const day = "2026-12-24";
    await writeFile(
      usageFile,
      `${JSON.stringify(legacy44UsageFile({ liveReads: { [day]: 2 } }), null, 2)}\n`,
    );
    const first = new UsageStore(usageFile, 5, () => new Date("2026-12-24T08:00:00.000Z"));
    expect(await first.liveReadsToday()).toBe(2);
    await first.flush();
    const migrated = JSON.parse(await readFile(usageFile, "utf8")) as { schema: number; live_reads: Record<string, number> };
    expect(migrated.schema).toBe(1);
    expect(migrated.live_reads[day]).toBe(2);
    const second = new UsageStore(usageFile, 5, () => new Date("2026-12-24T09:00:00.000Z"));
    expect(await second.liveReadsToday()).toBe(2);
    await second.flush();
    const again = JSON.parse(await readFile(usageFile, "utf8")) as { schema: number; live_reads: Record<string, number> };
    expect(again.schema).toBe(1);
    expect(again.live_reads[day]).toBe(2);
  });
});
