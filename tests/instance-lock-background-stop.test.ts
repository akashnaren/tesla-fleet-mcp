import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { acquireServerInstanceLock, releaseServerInstanceLock } from "../src/instance-lock.js";
import { closeRuntime } from "../src/runtime.js";
import {
  armTelemetryStopRetry,
  stopStreamingWithoutWake,
  telemetryBudgetFor,
  telemetryStopStatus,
  waitForTelemetryStopRound,
} from "../src/telemetry-budget.js";
import { handleTelemetryPush } from "../src/telemetry-receiver.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";
import type { IncomingMessage, ServerResponse } from "node:http";

const VIN = "5YJ3E1EA1KF000001";
const DAYTIME = new Date("2026-07-15T18:00:00.000Z");
const FIFTEEN_MIN_MS = 15 * 60 * 1000;
const TEN_MIN_MS = 10 * 60 * 1000;
const SHUTDOWN_BUDGET_MS = 5_000;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const children: ChildProcessWithoutNullStreams[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];

function telemetryRequest(vin: string): IncomingMessage {
  return {
    method: "POST",
    headers: { authorization: "Bearer telemetry-secret-token" },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ vin, data: { Soc: 70 } }));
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

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return {
    lines,
    restore: () => {
      process.stderr.write = original;
    },
  };
}

describe("instance lock and background stop", () => {
  afterEach(async () => {
    for (const child of children.splice(0)) {
      child.kill("SIGTERM");
    }
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  it("lets two stdio servers share a data dir when longevity is off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-stdio-share-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(tokensFile, `${JSON.stringify({ refresh_token: "refresh-token-original" }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const mock = createServer((req, res) => {
      const url = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/oauth2/v3/token")) {
        res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
      } else {
        res.end(JSON.stringify({ response: [] }));
      }
    });
    servers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const env = {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      TESLA_CLIENT_ID: "client-id",
      TESLA_CLIENT_SECRET: "super-secret-client",
      TESLA_REFRESH_TOKEN: "refresh-token-original",
      TESLA_TOKENS_FILE: tokensFile,
      TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_REGION: "na",
    };
    const first = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(first);
    await waitForStderr(first, /listening on stdio/, 8_000);
    const second = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(second);
    await waitForStderr(second, /listening on stdio/, 8_000);
  });

  it("fails a second HTTP server on the same data dir and lets odometer run beside the holder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-instance-lock-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(tokensFile, `${JSON.stringify({ refresh_token: "refresh-token-original" }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const mock = createServer((req, res) => {
      const url = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/oauth2/v3/token")) {
        res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
      } else {
        res.end(JSON.stringify({ response: [] }));
      }
    });
    servers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const env = {
      ...process.env,
      MCP_TRANSPORT: "http",
      PORT: "0",
      MCP_AUTH_TOKEN: "http-secret-token-16",
      TESLA_CLIENT_ID: "client-id",
      TESLA_CLIENT_SECRET: "super-secret-client",
      TESLA_REFRESH_TOKEN: "refresh-token-original",
      TESLA_TOKENS_FILE: tokensFile,
      TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_REGION: "na",
    };
    const first = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(first);
    await waitForStderr(first, /listening on/, 8_000);

    const second = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(second);
    const secondErrPromise = readAll(second.stderr);
    const secondExit = await waitForExit(second, 8_000);
    const secondErr = await secondErrPromise;
    expect(secondExit).not.toBe(0);
    expect(secondErr).toMatch(/already running|instance lock|data dir/i);

    const odometer = spawn(
      process.execPath,
      ["--import", "tsx", join(root, "src/cli.ts"), "odometer", "help"],
      { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] },
    );
    children.push(odometer);
    const odometerExit = await waitForExit(odometer, 8_000);
    expect(odometerExit).toBe(0);
  });

  it("does not duplicate a stop round when two server processes share one data dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-instance-stop-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(tokensFile, `${JSON.stringify({ refresh_token: "refresh-token-original" }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(
      join(dir, "telemetry-budget.json"),
      `${JSON.stringify(
        {
          month: "2026-07",
          observed_signals: 1,
          reservations: {},
          stop: {
            pending: true,
            stopped: false,
            threshold_month: "2026-07",
            cooldown_until: "2026-07-15T17:00:00.000Z",
            cooldown_ms: FIFTEEN_MIN_MS,
            failed_rounds: 1,
          },
        },
        null,
        2,
      )}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    let deletes = 0;
    const mock = createServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "DELETE" && url.includes("/fleet_telemetry_config")) {
        deletes += 1;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/oauth2/v3/token")) {
        res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
      } else if (url.includes("/fleet_telemetry_config")) {
        res.end(
          JSON.stringify({
            response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
          }),
        );
      } else {
        res.end(JSON.stringify({ response: [] }));
      }
    });
    servers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const env = {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      TESLA_CLIENT_ID: "client-id",
      TESLA_CLIENT_SECRET: "super-secret-client",
      TESLA_REFRESH_TOKEN: "refresh-token-original",
      TESLA_TOKENS_FILE: tokensFile,
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
      TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_REGION: "na",
    };
    const first = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(first);
    await waitForStderr(first, /listening on stdio/, 8_000);
    const second = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(second);
    const secondExit = await waitForExit(second, 8_000);
    expect(secondExit).not.toBe(0);
    await delay(1_500);
    expect(deletes).toBe(4);
  });

  it("reclaims the instance lock after the holder exits and does not steal from a live holder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-instance-reclaim-"));
    const first = acquireServerInstanceLock(dir);
    expect(() => acquireServerInstanceLock(dir)).toThrow(/already running|instance lock|data dir/i);
    releaseServerInstanceLock(first);
    const second = acquireServerInstanceLock(dir);
    releaseServerInstanceLock(second);
  });

  it("reclaims the instance lock after the holder is killed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-instance-kill-"));
    const tokensFile = join(dir, "tokens.json");
    await writeFile(tokensFile, `${JSON.stringify({ refresh_token: "refresh-token-original" }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const mock = createServer((req, res) => {
      const url = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/oauth2/v3/token")) {
        res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
      } else {
        res.end(JSON.stringify({ response: [] }));
      }
    });
    servers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const env = {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      TESLA_CLIENT_ID: "client-id",
      TESLA_CLIENT_SECRET: "super-secret-client",
      TESLA_REFRESH_TOKEN: "refresh-token-original",
      TESLA_TOKENS_FILE: tokensFile,
      TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
      TESLA_REGION: "na",
    };
    const first = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env: { ...env, MCP_TRANSPORT: "http", PORT: "0", MCP_AUTH_TOKEN: "http-secret-token-16" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(first);
    await waitForStderr(first, /listening on/, 8_000);
    first.kill("SIGKILL");
    await waitForExit(first, 8_000);
    const second = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env: { ...env, MCP_TRANSPORT: "http", PORT: "0", MCP_AUTH_TOKEN: "http-secret-token-16" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(second);
    await waitForStderr(second, /listening on/, 8_000);
  });

  it("rate-limits the empty-allowlist warning to one line per interval with a suppressed count", async () => {
    let now = DAYTIME;
    const dir = await mkdtemp(join(tmpdir(), "tfm-allowlist-warn-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: join(dir, "telemetry-budget.json"),
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.now = () => now;
    telemetryBudgetFor(runtime).beginStopRound("2026-07");
    telemetryBudgetFor(runtime).markStopFailed(now);
    now = new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS);
    const capture = captureStderr();
    try {
      for (let i = 0; i < 200; i += 1) {
        await armTelemetryStopRetry(runtime);
        await waitForTelemetryStopRound(runtime);
      }
      const warnings = capture.lines.filter((line) => line.includes("TESLA_ALLOWED_VINS is empty"));
      expect(warnings).toHaveLength(1);
      now = new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS + TEN_MIN_MS);
      await armTelemetryStopRetry(runtime);
      await waitForTelemetryStopRound(runtime);
      const later = capture.lines.filter((line) => line.includes("TESLA_ALLOWED_VINS is empty"));
      expect(later).toHaveLength(2);
      expect(later[1]).toMatch(/suppressed 199/i);
    } finally {
      capture.restore();
      await closeRuntime(runtime);
    }
  });

  it("does not let an expired stop round block startup or ingest when Tesla is slow", async () => {
    let now = DAYTIME;
    const dir = await mkdtemp(join(tmpdir(), "tfm-slow-stop-"));
    const { runtime, calls } = createTestRuntime(async (call) => {
      if (call.url.includes("/fleet_telemetry_config")) {
        await delay(250);
      }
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
    now = new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS);

    const startupStarted = Date.now();
    await armTelemetryStopRetry(runtime);
    const startupElapsed = Date.now() - startupStarted;
    // Mocked retry round: 4 GET+DELETE pairs at 250 ms plus 50+100+200 ms backoff.
    expect(startupElapsed).toBeLessThan(1_000);
    expect(deleteCount(calls)).toBeLessThan(8);

    const ingestStarted = Date.now();
    const { res, status } = telemetryResponse();
    await handleTelemetryPush(runtime, telemetryRequest(VIN), res);
    const ingestElapsed = Date.now() - ingestStarted;
    expect(status()).toBe(202);
    expect(ingestElapsed).toBeLessThan(1_000);
    expect(deleteCount(calls)).toBeLessThan(8);

    await waitForTelemetryStopRound(runtime);
    expect(deleteCount(calls)).toBe(8);
    expect(telemetryStopStatus(runtime).failed_rounds).toBe(2);
    await closeRuntime(runtime);
  });

  it("persists a pending stop before the first round starts and resumes it after SIGKILL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-persist-pending-"));
    const budgetFile = join(dir, "telemetry-budget.json");
    let releaseHang: (() => void) | undefined;
    const hung = new Promise<void>((resolve) => {
      releaseHang = resolve;
    });
    const { runtime } = createTestRuntime(async (call) => {
      if (call.url.includes("/fleet_telemetry_config")) {
        await hung;
      }
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return activeConfig();
      }
      if (call.method === "DELETE" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ response: { result: true } });
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: budgetFile,
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => DAYTIME;
    const { res, status } = telemetryResponse();
    await handleTelemetryPush(runtime, telemetryRequest(VIN), res);
    expect(status()).toBe(202);
    const persisted = JSON.parse(await readFile(budgetFile, "utf8")) as { stop?: { pending?: boolean } };
    expect(persisted.stop?.pending).toBe(true);
    releaseHang?.();
    await closeRuntime(runtime);

    await writeFile(
      budgetFile,
      `${JSON.stringify(
        {
          month: "2026-07",
          observed_signals: 1,
          reservations: {},
          stop: {
            pending: true,
            stopped: false,
            threshold_month: "2026-07",
            cooldown_until: null,
            cooldown_ms: null,
            failed_rounds: 0,
          },
        },
        null,
        2,
      )}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    let deletes = 0;
    const mock = createServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "DELETE" && url.includes("/fleet_telemetry_config")) {
        deletes += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ response: { result: true } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/oauth2/v3/token")) {
        res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
      } else if (url.includes("/fleet_telemetry_config")) {
        res.end(
          JSON.stringify({
            response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
          }),
        );
      } else {
        res.end(JSON.stringify({ response: [] }));
      }
    });
    servers.push(mock);
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const address = mock.address();
    if (!address || typeof address === "string") {
      throw new Error("mock server failed to bind");
    }
    const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
      cwd: root,
      env: {
        ...process.env,
        MCP_TRANSPORT: "stdio",
        TESLA_CLIENT_ID: "client-id",
        TESLA_CLIENT_SECRET: "super-secret-client",
        TESLA_REFRESH_TOKEN: "refresh-token-original",
        TESLA_TOKENS_FILE: join(dir, "tokens.json"),
        TESLA_TELEMETRY_BUDGET_FILE: budgetFile,
        TESLA_LONGEVITY: "1",
        TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
        TESLA_ALLOWED_VINS: VIN,
        TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
        TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
        TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
        TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
        TESLA_REGION: "na",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    await waitForStderr(child, /listening on stdio/, 8_000);
    const started = Date.now();
    while (deletes < 1 && Date.now() - started < 4_000) {
      await delay(50);
    }
    expect(deletes).toBeGreaterThanOrEqual(1);
  });

  it("shuts down within 5s on SIGTERM with a hung Tesla API and flushes snapshots first", async () => {
    const measured = await measureHungShutdown("sigterm");
    expect(measured.elapsedMs).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
    expect(measured.pending).toBe(true);
    expect(measured.snapshotWritten).toBe(true);
  });

  it("shuts down within 5s when stdio closes with a hung Tesla API", async () => {
    const measured = await measureHungShutdown("stdio");
    expect(measured.elapsedMs).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
    expect(measured.pending).toBe(true);
    expect(measured.snapshotWritten).toBe(true);
  });

  it("shuts down within 5s after SIGTERM even when TESLA_HTTP_TIMEOUT_MS is 120000", async () => {
    const measured = await measureHungShutdown("timeout");
    expect(measured.elapsedMs).toBeLessThanOrEqual(SHUTDOWN_BUDGET_MS);
    expect(measured.lockReleased).toBe(true);
    expect(measured.pending).toBe(true);
  });

  it("caps an in-flight background stop on shutdown without an unhandled rejection", async () => {
    let now = DAYTIME;
    const dir = await mkdtemp(join(tmpdir(), "tfm-stop-shutdown-"));
    const rejections: unknown[] = [];
    const onReject = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onReject);
    const { runtime, calls } = createTestRuntime(async (call) => {
      if (call.url.includes("/fleet_telemetry_config")) {
        await delay(80);
      }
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
    now = new Date(DAYTIME.getTime() + FIFTEEN_MIN_MS);
    await armTelemetryStopRetry(runtime);
    const started = Date.now();
    await closeRuntime(runtime);
    expect(Date.now() - started).toBeLessThanOrEqual(5_000);
    await delay(20);
    process.off("unhandledRejection", onReject);
    expect(rejections).toEqual([]);
    expect(telemetryStopStatus(runtime).pending).toBe(true);
  });
});

async function measureHungShutdown(mode: "sigterm" | "stdio" | "timeout"): Promise<{
  elapsedMs: number;
  pending: boolean;
  snapshotWritten: boolean;
  lockReleased: boolean;
}> {
  const dir = await mkdtemp(join(tmpdir(), `tfm-hung-shutdown-${mode}-`));
  const tokensFile = join(dir, "tokens.json");
  const budgetFile = join(dir, "telemetry-budget.json");
  const snapshotFile = join(dir, "snapshots.json");
  await writeFile(tokensFile, `${JSON.stringify({ refresh_token: "refresh-token-original" }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await writeFile(
    budgetFile,
    `${JSON.stringify(
      {
        month: new Date().toISOString().slice(0, 7),
        observed_signals: 1,
        reservations: {},
        stop: {
          pending: true,
          stopped: false,
          threshold_month: new Date().toISOString().slice(0, 7),
          cooldown_until: null,
          cooldown_ms: null,
          failed_rounds: 0,
        },
      },
      null,
      2,
    )}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await writeFile(
    snapshotFile,
    `${JSON.stringify({ snapshots: [] }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const mock = createServer((req, res) => {
    const url = req.url ?? "";
    if (url.includes("/fleet_telemetry_config")) {
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (url.includes("/oauth2/v3/token")) {
      res.end(JSON.stringify({ access_token: "access-token-value", expires_in: 3600, token_type: "Bearer" }));
    } else if (url.includes("/vehicle_data")) {
      res.end(
        JSON.stringify({
          response: {
            vin: VIN,
            charge_state: { battery_level: 70 },
            vehicle_state: { odometer: 1200, locked: true },
          },
        }),
      );
    } else {
      res.end(JSON.stringify({ response: [{ vin: VIN, display_name: "Test", state: "online" }] }));
    }
  });
  servers.push(mock);
  await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
  const address = mock.address();
  if (!address || typeof address === "string") {
    throw new Error("mock server failed to bind");
  }
  const env = {
    ...process.env,
    MCP_TRANSPORT: mode === "stdio" ? "stdio" : "http",
    PORT: "0",
    MCP_AUTH_TOKEN: "http-secret-token-16",
    TESLA_CLIENT_ID: "client-id",
    TESLA_CLIENT_SECRET: "super-secret-client",
    TESLA_REFRESH_TOKEN: "refresh-token-original",
    TESLA_TOKENS_FILE: tokensFile,
    TESLA_SNAPSHOT_FILE: snapshotFile,
    TESLA_TELEMETRY_BUDGET_FILE: budgetFile,
    TESLA_LONGEVITY: "1",
    TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
    TESLA_ALLOWED_VINS: VIN,
    TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
    TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    TESLA_FLEET_API_BASE: `http://127.0.0.1:${address.port}`,
    TESLA_AUTH_BASE: `http://127.0.0.1:${address.port}`,
    TESLA_REGION: "na",
    ...(mode === "timeout" ? { TESLA_HTTP_TIMEOUT_MS: "120000" } : {}),
  };
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/cli.ts")], {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  await waitForStderr(child, /listening on/, 8_000);
  await delay(200);
  const started = Date.now();
  if (mode === "stdio") {
    child.stdin.end();
  } else {
    child.kill("SIGTERM");
  }
  const exit = await waitForExit(child, 20_000);
  const elapsedMs = Date.now() - started;
  expect(exit).toBe(0);
  const persisted = JSON.parse(await readFile(budgetFile, "utf8")) as { stop?: { pending?: boolean } };
  const snapshotWritten = existsSync(snapshotFile) || existsSync(`${snapshotFile}.pending`);
  let lockReleased = false;
  try {
    const lock = acquireServerInstanceLock(dir);
    releaseServerInstanceLock(lock);
    lockReleased = true;
  } catch {
    lockReleased = false;
  }
  return {
    elapsedMs,
    pending: persisted.stop?.pending === true,
    snapshotWritten,
    lockReleased,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("child did not exit")), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function waitForStderr(child: ChildProcessWithoutNullStreams, pattern: RegExp, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("stderr timeout")), timeoutMs);
    const onData = (chunk: Buffer | string) => {
      if (pattern.test(String(chunk))) {
        clearTimeout(timer);
        child.stderr.off("data", onData);
        resolve();
      }
    };
    child.stderr.on("data", onData);
  });
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
