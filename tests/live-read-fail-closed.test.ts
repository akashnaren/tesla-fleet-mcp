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
    await writeFile(
      usageFile,
      `${JSON.stringify({ live_reads: { [new Date().toISOString().slice(0, 10)]: 2 } }, null, 2)}\n`,
    );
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
});
