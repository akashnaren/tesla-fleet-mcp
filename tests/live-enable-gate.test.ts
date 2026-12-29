import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../src/mcp/server.js";
import { SnapshotStore } from "../src/snapshot-store.js";
import {
  armTelemetryStopRetry,
  resumePendingTelemetryStop,
  stopStreamingWithoutWake,
  telemetryBudgetFor,
  telemetryStopRetryArmed,
  telemetryStopStatus,
  waitForTelemetryStopRound,
} from "../src/telemetry-budget.js";
import { flushMqttTelemetry, handleTelemetryPush, ingestMqttTelemetry } from "../src/telemetry-receiver.js";
import { closeRuntime } from "../src/runtime.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const BLOCKED = "5YJ3E1EA1KF000002";
const DAYTIME = new Date("2026-07-15T18:00:00.000Z");
const MONTH_END = new Date("2026-07-31T23:00:00.000Z");
const NEXT_MONTH = new Date("2026-08-01T00:00:00.000Z");
const NEXT_MONTH_LATER = new Date("2026-08-15T18:00:00.000Z");
const FIFTEEN_MIN_MS = 15 * 60 * 1000;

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

function activeConfig() {
  return jsonResponse({
    response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
  });
}

function deleteCount(calls: { method: string; url: string }[]): number {
  return calls.filter((item) => item.method === "DELETE" && item.url.includes("/fleet_telemetry_config")).length;
}

describe("live-enable gate", () => {
  it("holds further delete rounds during the cooldown after four failed deletes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-cooldown-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => DAYTIME;
    telemetryBudgetFor(runtime).recordObserved(1);
    expect(await stopStreamingWithoutWake(runtime)).toEqual([]);
    const firstRound = deleteCount(calls);
    expect(firstRound).toBe(4);
    const status = telemetryStopStatus(runtime);
    expect(status.pending).toBe(true);
    expect(status.failed_rounds).toBe(1);
    expect(status.cooldown_ms).toBe(FIFTEEN_MIN_MS);
    expect(status.threshold_month).toBe("2026-07");
    for (let i = 0; i < 20; i += 1) {
      const { res, status: code } = telemetryResponse();
      await handleTelemetryPush(runtime, telemetryRequest(VIN), res);
      expect(code()).toBe(202);
    }
    expect(deleteCount(calls)).toBe(firstRound);
    expect(calls.some((item) => item.url.includes("/wake_up"))).toBe(false);
    expect(calls.some((item) => item.url.includes(BLOCKED))).toBe(false);
    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const resource = await client.readResource({ uri: "tesla://vehicles/longevity" });
    const text = resource.contents[0] && "text" in resource.contents[0] ? resource.contents[0].text : "";
    expect(text).toContain("\"pending\":true");
    expect(text).toContain("\"threshold_month\":\"2026-07\"");
    expect(text).toContain("Tesla telemetry config stays active and keeps billing during cooldown.");
    const toolStatus = await client.callTool({ name: "tesla_status", arguments: {} });
    const statusText = (toolStatus.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(statusText).toContain("telemetry_stop");
    expect(statusText).toContain("2026-07");
    expect(statusText).toContain("Tesla telemetry config stays active and keeps billing during cooldown.");
    await closeRuntime(runtime);
  });

  it("holds MQTT delete rounds during the same cooldown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-mqtt-cooldown-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => DAYTIME;
    telemetryBudgetFor(runtime).recordObserved(1);
    await stopStreamingWithoutWake(runtime);
    const firstRound = deleteCount(calls);
    expect(firstRound).toBe(4);
    for (let i = 0; i < 20; i += 1) {
      await ingestMqttTelemetry(runtime, VIN, "Soc", 70);
      await flushMqttTelemetry(runtime);
    }
    expect(deleteCount(calls)).toBe(firstRound);
    await closeRuntime(runtime);
  });

  it("retries a pending stop from a timer after the cooldown without a new ingest", async () => {
    let now = DAYTIME;
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-timer-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => now;
    telemetryBudgetFor(runtime).recordObserved(1);
    await stopStreamingWithoutWake(runtime);
    expect(deleteCount(calls)).toBe(4);
    expect(telemetryStopRetryArmed(runtime)).toBe(true);
    armTelemetryStopRetry(runtime);
    now = new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS);
    await resumePendingTelemetryStop(runtime);
    expect(deleteCount(calls)).toBe(8);
    expect(telemetryStopStatus(runtime).failed_rounds).toBe(2);
    expect(telemetryStopStatus(runtime).cooldown_ms).toBe(FIFTEEN_MIN_MS * 2);
    await closeRuntime(runtime);
  });

  it("keeps the cooldown across a restart and re-arms the retry timer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-restart-"));
    const env = {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    };
    const handler = (call: { method: string; url: string }) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    };
    const first = createTestRuntime(handler, env);
    first.runtime.config.telemetryBillingMarginUsd = 0;
    first.runtime.config.telemetrySignalBudget = 1;
    first.runtime.now = () => DAYTIME;
    telemetryBudgetFor(first.runtime).recordObserved(1);
    await stopStreamingWithoutWake(first.runtime);
    expect(deleteCount(first.calls)).toBe(4);
    await closeRuntime(first.runtime);

    const second = createTestRuntime(handler, env);
    second.runtime.config.telemetryBillingMarginUsd = 0;
    second.runtime.config.telemetrySignalBudget = 1;
    second.runtime.now = () => DAYTIME;
    armTelemetryStopRetry(second.runtime);
    expect(telemetryStopStatus(second.runtime).pending).toBe(true);
    expect(telemetryStopStatus(second.runtime).cooldown_until).toBe(
      new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS).toISOString(),
    );
    telemetryBudgetFor(second.runtime).recordObserved(1);
    await stopStreamingWithoutWake(second.runtime);
    expect(deleteCount(second.calls)).toBe(0);
    await closeRuntime(second.runtime);
  });

  it("keeps retrying a month-end failed stop after rollover without waiting for 90% of the next month", async () => {
    let now = MONTH_END;
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-month-fail-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => now;
    telemetryBudgetFor(runtime).recordObserved(1);
    await stopStreamingWithoutWake(runtime);
    expect(deleteCount(calls)).toBe(4);
    expect(telemetryStopStatus(runtime).threshold_month).toBe("2026-07");
    now = new Date(NEXT_MONTH.getTime() + FIFTEEN_MIN_MS);
    expect(telemetryBudgetFor(runtime).snapshot(0).observed_signals).toBe(0);
    await resumePendingTelemetryStop(runtime);
    expect(deleteCount(calls)).toBe(8);
    expect(telemetryStopStatus(runtime).pending).toBe(true);
    expect(telemetryStopStatus(runtime).threshold_month).toBe("2026-07");
    await closeRuntime(runtime);
  });

  it("records the stop against the threshold month so a new-month config can still be stopped", async () => {
    let now = MONTH_END;
    let deletesFail = true;
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-threshold-month-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config") && deletesFail) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => now;
    telemetryBudgetFor(runtime).recordObserved(1);
    await stopStreamingWithoutWake(runtime);
    expect(deleteCount(calls)).toBe(4);
    now = new Date(NEXT_MONTH.getTime() + FIFTEEN_MIN_MS);
    deletesFail = false;
    await resumePendingTelemetryStop(runtime);
    expect(telemetryStopStatus(runtime).pending).toBe(false);
    expect(telemetryStopStatus(runtime).stopped).toBe(true);
    expect(telemetryStopStatus(runtime).threshold_month).toBe("2026-07");
    const deletesAfterJulyStop = deleteCount(calls);
    now = NEXT_MONTH_LATER;
    telemetryBudgetFor(runtime).recordObserved(1);
    expect(await stopStreamingWithoutWake(runtime)).toEqual([VIN]);
    expect(deleteCount(calls)).toBe(deletesAfterJulyStop + 1);
    expect(telemetryStopStatus(runtime).threshold_month).toBe("2026-08");
    expect(calls.some((item) => item.url.includes("/wake_up"))).toBe(false);
    await closeRuntime(runtime);
  });

  it("quarantines a pending snapshot file whose top level is JSON null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-pending-null-"));
    const snapPath = join(dir, "snapshots.json");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(`${snapPath}.pending`, "null\n", { encoding: "utf8", mode: 0o600 });
    const store = new SnapshotStore(64, snapPath, join(dir, "snapshot-lock.sqlite"));
    await store.load({ persistRewrite: false });
    const names = await readdir(dir);
    expect(names).not.toContain("snapshots.json.pending");
    expect(names.some((name) => name.startsWith("snapshots.json.pending.corrupt."))).toBe(true);
    expect(store.list()).toEqual([]);
    expect(JSON.parse(await readFile(snapPath, "utf8"))).toEqual({ snapshots: [] });
  });

  it("quarantines a pending snapshot file whose top level is not an object", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-pending-nonobject-"));
    const snapPath = join(dir, "snapshots.json");
    await writeFile(snapPath, `${JSON.stringify({ snapshots: [] }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(`${snapPath}.pending`, "42\n", { encoding: "utf8", mode: 0o600 });
    const store = new SnapshotStore(64, snapPath, join(dir, "snapshot-lock.sqlite"));
    await store.load({ persistRewrite: false });
    const names = await readdir(dir);
    expect(names).not.toContain("snapshots.json.pending");
    expect(names.some((name) => name.startsWith("snapshots.json.pending.corrupt."))).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it("joins concurrent stop triggers after cooldown expiry into one round with exact delete and cooldown counts", async () => {
    let now = DAYTIME;
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-single-flight-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => now;
    telemetryBudgetFor(runtime).recordObserved(1);
    await stopStreamingWithoutWake(runtime);
    expect(deleteCount(calls)).toBe(4);
    expect(telemetryStopStatus(runtime).failed_rounds).toBe(1);
    expect(telemetryStopStatus(runtime).cooldown_ms).toBe(FIFTEEN_MIN_MS);
    now = new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS);
    const bearer = telemetryResponse();
    await Promise.all([
      resumePendingTelemetryStop(runtime),
      armTelemetryStopRetry(runtime),
      handleTelemetryPush(runtime, telemetryRequest(VIN), bearer.res),
      ingestMqttTelemetry(runtime, VIN, "Soc", 70).then(() => flushMqttTelemetry(runtime)),
    ]);
    await waitForTelemetryStopRound(runtime);
    expect(deleteCount(calls)).toBe(8);
    expect(telemetryStopStatus(runtime).failed_rounds).toBe(2);
    expect(telemetryStopStatus(runtime).cooldown_ms).toBe(FIFTEEN_MIN_MS * 2);
    expect(telemetryStopStatus(runtime).pending).toBe(true);
    expect(calls.some((item) => item.url.includes("/wake_up"))).toBe(false);
    expect(calls.some((item) => item.url.includes(BLOCKED))).toBe(false);
    await closeRuntime(runtime);
  });

  it("joins four concurrent ingests into one stop round with exactly four deletes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-four-ingest-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => DAYTIME;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        const { res } = telemetryResponse();
        await handleTelemetryPush(runtime, telemetryRequest(VIN), res);
      }),
    );
    await waitForTelemetryStopRound(runtime);
    expect(deleteCount(calls)).toBe(4);
    expect(telemetryStopStatus(runtime).failed_rounds).toBe(1);
    expect(telemetryStopStatus(runtime).cooldown_ms).toBe(FIFTEEN_MIN_MS);
    await closeRuntime(runtime);
  });

  it("keeps a pending stop pending after restart when the allowlist is empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-restart-no-allow-"));
    const shared = {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    };
    const handler = (call: { method: string; url: string }) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    };
    const first = createTestRuntime(handler, { ...shared, TESLA_ALLOWED_VINS: VIN });
    first.runtime.config.telemetryBillingMarginUsd = 0;
    first.runtime.config.telemetrySignalBudget = 1;
    first.runtime.now = () => DAYTIME;
    telemetryBudgetFor(first.runtime).recordObserved(1);
    await stopStreamingWithoutWake(first.runtime);
    expect(deleteCount(first.calls)).toBe(4);
    await closeRuntime(first.runtime);

    const second = createTestRuntime(handler, shared);
    second.runtime.config.telemetryBillingMarginUsd = 0;
    second.runtime.config.telemetrySignalBudget = 1;
    second.runtime.now = () => new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS);
    await armTelemetryStopRetry(second.runtime);
    await waitForTelemetryStopRound(second.runtime);
    await resumePendingTelemetryStop(second.runtime);
    await stopStreamingWithoutWake(second.runtime);
    expect(deleteCount(second.calls)).toBe(0);
    expect(telemetryStopStatus(second.runtime).pending).toBe(true);
    expect(telemetryStopStatus(second.runtime).stopped).toBe(false);
    expect(telemetryStopStatus(second.runtime).blocked_reason).toContain("No telemetry config delete was sent.");
    await closeRuntime(second.runtime);
  });

  it("resets failed rounds after a successful stop so the next failure starts at 15 minutes", async () => {
    let now = DAYTIME;
    let deletesFail = true;
    const dir = await mkdtemp(join(tmpdir(), "tfm-gate-reset-rounds-"));
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config") && deletesFail) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => now;
    telemetryBudgetFor(runtime).recordObserved(1);
    await stopStreamingWithoutWake(runtime);
    expect(deleteCount(calls)).toBe(4);
    expect(telemetryStopStatus(runtime).cooldown_ms).toBe(FIFTEEN_MIN_MS);
    now = new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS);
    deletesFail = false;
    await resumePendingTelemetryStop(runtime);
    expect(telemetryStopStatus(runtime).stopped).toBe(true);
    expect(telemetryStopStatus(runtime).failed_rounds).toBe(0);
    now = NEXT_MONTH_LATER;
    deletesFail = true;
    telemetryBudgetFor(runtime).recordObserved(1);
    await stopStreamingWithoutWake(runtime);
    expect(telemetryStopStatus(runtime).failed_rounds).toBe(1);
    expect(telemetryStopStatus(runtime).cooldown_ms).toBe(FIFTEEN_MIN_MS);
    await closeRuntime(runtime);
  });
});
