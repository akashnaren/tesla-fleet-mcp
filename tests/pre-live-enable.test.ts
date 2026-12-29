import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { longevityStoreFor } from "../src/longevity-store.js";
import { SnapshotStore } from "../src/snapshot-store.js";
import { stopStreamingWithoutWake, telemetryBudgetFor } from "../src/telemetry-budget.js";
import { handleTelemetryPush } from "../src/telemetry-receiver.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const BLOCKED = "5YJ3E1EA1KF000002";
const DAYTIME = new Date("2026-07-15T18:00:00.000Z");
const NEXT_MONTH = new Date("2026-08-01T00:00:00.000Z");

function telemetryRequest(vin: string): IncomingMessage {
  return {
    method: "POST",
    headers: { authorization: "Bearer telemetry-secret-token" },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ vin, data: { Soc: 70, ModuleTempMax: 22 } }));
    },
  } as unknown as IncomingMessage;
}

function telemetryResponse(): { res: ServerResponse; status: () => number } {
  let status = 0;
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end() {
      return res;
    },
  } as unknown as ServerResponse;
  return { res, status: () => status };
}

describe("pre-live enable", () => {
  it("refuses bearer ingest and stores nothing when longevity is on and the allowlist is empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-prelive-empty-allow-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
    });
    runtime.now = () => DAYTIME;
    const { res, status } = telemetryResponse();
    await handleTelemetryPush(runtime, telemetryRequest(VIN), res);
    expect(status()).toBe(403);
    expect(longevityStoreFor(runtime)?.samplesFor(VIN) ?? []).toEqual([]);
    expect(runtime.snapshots.get(VIN)).toBeUndefined();
  });

  it("drops a non-allowed VIN on the bearer path and never stores it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-prelive-blocked-vin-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: VIN,
    });
    runtime.now = () => DAYTIME;
    const { res, status } = telemetryResponse();
    await handleTelemetryPush(runtime, telemetryRequest(BLOCKED), res);
    expect(status()).toBe(403);
    expect(longevityStoreFor(runtime)?.samplesFor(BLOCKED) ?? []).toEqual([]);
    expect(runtime.snapshots.get(BLOCKED)).toBeUndefined();
  });

  it("retries a failed telemetry delete with bounded backoff and still never wakes a car", async () => {
    let deletes = 0;
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({
          response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
        });
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        deletes += 1;
        if (deletes < 3) {
          return jsonResponse({ error: "unavailable" }, 503);
        }
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => DAYTIME;
    telemetryBudgetFor(runtime).recordObserved(1);
    const stopped = await stopStreamingWithoutWake(runtime);
    expect(stopped).toEqual([VIN]);
    expect(deletes).toBe(3);
    expect(calls.some((item) => item.url.includes("/wake_up"))).toBe(false);
    expect(calls.some((item) => item.url.includes(BLOCKED))).toBe(false);
    const deletesAfterStop = calls.filter((item) => item.method === "DELETE").length;
    await stopStreamingWithoutWake(runtime);
    expect(calls.filter((item) => item.method === "DELETE")).toHaveLength(deletesAfterStop);
  });

  it("clears the stop flag at the UTC month rollover and can stop again", async () => {
    let now = DAYTIME;
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({
          response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
        });
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => now;
    telemetryBudgetFor(runtime).recordObserved(1);
    expect(await stopStreamingWithoutWake(runtime)).toEqual([VIN]);
    const deletesInJuly = calls.filter((item) => item.method === "DELETE").length;
    now = NEXT_MONTH;
    telemetryBudgetFor(runtime).recordObserved(1);
    expect(await stopStreamingWithoutWake(runtime)).toEqual([VIN]);
    expect(calls.filter((item) => item.method === "DELETE").length).toBe(deletesInJuly + 1);
    expect(calls.some((item) => item.url.includes("/wake_up"))).toBe(false);
  });

  it("quarantines a pending snapshot file that is valid JSON but not a snapshot list", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-prelive-pending-shape-"));
    const snapPath = join(dir, "snapshots.json");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(`${snapPath}.pending`, `${JSON.stringify({ snapshots: "not-a-list" }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const store = new SnapshotStore(64, snapPath, join(dir, "snapshot-lock.sqlite"));
    await store.load({ persistRewrite: false });
    const names = await readdir(dir);
    expect(names).not.toContain("snapshots.json.pending");
    expect(names.some((name) => name.startsWith("snapshots.json.pending.corrupt."))).toBe(true);
    expect(store.list()).toEqual([]);
    expect(JSON.parse(await readFile(snapPath, "utf8"))).toEqual({ snapshots: [] });
  });
});
