import { statSync } from "node:fs";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallFrictionLog,
  SIZE_HARD_CAP_BYTES,
  SIZE_TARGET_BYTES,
  SIZE_WATERMARK_BYTES,
  hashArgs,
} from "../src/call-friction-log.js";
import { redactSecrets } from "../src/redact.js";
import { createMcpServer } from "../src/mcp/server.js";
import { formatClientSnippets } from "../src/print-config.js";
import { capStructuredBytes } from "../src/mcp/result.js";
import { startHttp, resetAuthRateLimiter } from "../src/transports/http.js";
import { writeXdgConfig } from "../src/xdg-config.js";
import { createTestRuntime, defaultFleetHandler } from "./helpers.js";

const SECRET = "refresh-token-original";

describe("v1.5.1 friction log and CTO follow-ups", () => {
  it("records hashed args and never stores raw arguments or tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-friction-"));
    const path = join(dir, "call-friction.sqlite");
    const log = new CallFrictionLog(path, () => new Date("2026-12-28T20:00:00.000Z"), plentyOfDisk, () => false);
    log.record({
      tool: "get_vehicle",
      args: { vehicle: "Daily", authorization: "Bearer secret-token", refresh_token: SECRET },
      durationMs: 12,
      result: { content: [{ type: "text", text: "{\"ok\":true}" }] },
    });
    const listed = log.listForCaller(10);
    const key = await readFile(join(dir, "call-friction.key"));
    expect(listed.entries).toHaveLength(1);
    expect(listed.entries[0]?.args_hash).toBe(
      hashArgs({ vehicle: "Daily", authorization: "Bearer secret-token", refresh_token: SECRET }, key),
    );
    expect(listed.entries[0]?.args_hash).toHaveLength(64);
    expect(JSON.stringify(listed)).not.toContain(key.toString("hex"));
    const raw = await readFile(path);
    expect(raw.includes(Buffer.from(SECRET))).toBe(false);
    expect(raw.includes(Buffer.from("Bearer secret-token"))).toBe(false);
    expect(raw.includes(Buffer.from("Daily"))).toBe(false);
    log.close();
  });

  it("skips writes when disk space is low and never throws into the caller", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-friction-lowdisk-"));
    const log = new CallFrictionLog(
      join(dir, "call-friction.sqlite"),
      () => new Date("2026-12-28T20:00:00.000Z"),
      () => ({ freeBytes: 10, totalBytes: 1000 }),
      () => false,
    );
    expect(() =>
      log.record({
        tool: "tesla_status",
        args: {},
        durationMs: 1,
        result: { content: [{ type: "text", text: "{}" }] },
      }),
    ).not.toThrow();
    expect(log.listForCaller().entries).toHaveLength(0);
    log.close();
  });

  it("rolls raw rows older than 90 days into daily rollups outside the rest window", () => {
    let now = new Date("2026-06-01T18:00:00.000Z");
    const log = new CallFrictionLog(undefined, () => now, plentyOfDisk, () => false);
    log.record({
      tool: "list_vehicles",
      args: {},
      durationMs: 4,
      result: { content: [{ type: "text", text: "[]" }], structuredContent: { vehicles: [] } },
    });
    now = new Date("2026-10-01T18:00:00.000Z");
    log.maintain(true);
    const listed = log.listForCaller(10);
    expect(listed.entries).toHaveLength(0);
    expect(listed.rollups.length).toBeGreaterThan(0);
    log.close();
  });

  it("does not break a tool call when logging throws", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    runtime.callLog.record = () => {
      throw new Error("disk full");
    };
    const result = await callMcpTool(runtime, "list_vehicles", {});
    expect(result.isError).toBe(false);
    expect(result.structured).toMatchObject({ vehicles: expect.any(Array) });
    expect(JSON.parse(result.text)).toEqual(expect.any(Array));
  });

  it("returns matching structuredContent for list_vehicles and snapshot-all", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const list = await callMcpTool(runtime, "list_vehicles", {});
    expect(list.structured).toHaveProperty("vehicles");
    expect(list.structured).not.toHaveProperty("value");
    const snap = await callMcpTool(runtime, "get_vehicle_snapshot", {});
    expect(snap.structured).toHaveProperty("snapshots");
    expect(snap.structured).not.toHaveProperty("value");
  });

  it("keeps tesla_status structuredContent under 3500 bytes", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const status = await callMcpTool(runtime, "tesla_status", {});
    expect(Buffer.byteLength(JSON.stringify(status.structured))).toBeLessThanOrEqual(3_500);
    const capped = capStructuredBytes({ blob: "x".repeat(8_000), ok: true }, 3_500);
    expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThanOrEqual(3_500);
    expect(capped.truncated).toBe(true);
  });

  it("print-config reads XDG and does not default TESLA_READ_ONLY to 1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-print-"));
    const path = join(dir, "config.json");
    writeXdgConfig(path, { client_id: "xdg-client", region: "eu", read_only: false });
    const snippets = formatClientSnippets({ TESLA_CONFIG_PATH: path, TESLA_CLIENT_SECRET: "super-secret-client" });
    expect(snippets).toContain("xdg-client");
    expect(snippets).toContain("eu");
    expect(snippets).not.toContain("super-secret-client");
    expect(snippets).not.toMatch(/"TESLA_READ_ONLY": "1"/);
    expect(snippets).toContain("TESLA_READ_ONLY is omitted unless it is set");
    const unset = formatClientSnippets({});
    expect(unset).not.toMatch(/"TESLA_READ_ONLY": "1"/);
  });

  it("returns 413 for oversized HTTP bodies without resetting first", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: "http-secret-token",
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    try {
      const response = await postRaw(address.port, "http-secret-token", "x".repeat(300_000));
      expect(response.status).toBe(413);
      expect(response.body).toContain("payload_too_large");
    } finally {
      resetAuthRateLimiter();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("exposes a read-only friction log tool", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    await callMcpTool(runtime, "tesla_status", {});
    const log = await callMcpTool(runtime, "get_call_friction_log", { limit: 20 });
    expect(log.isError).toBe(false);
    expect(log.text).toContain("tesla_status");
    expect(log.text).not.toContain(SECRET);
  });

  it("hashes the same args differently with different HMAC keys", () => {
    const args = { vehicle: "Daily" };
    const left = hashArgs(args, Buffer.alloc(32, 1));
    const right = hashArgs(args, Buffer.alloc(32, 2));
    expect(left).toHaveLength(64);
    expect(right).toHaveLength(64);
    expect(left).not.toBe(right);
  });

  it("creates DB, WAL, SHM, and HMAC key files as mode 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-friction-mode-"));
    const path = join(dir, "call-friction.sqlite");
    const log = new CallFrictionLog(path, () => new Date("2026-12-28T20:00:00.000Z"), plentyOfDisk, () => false);
    log.record({
      tool: "tesla_status",
      args: {},
      durationMs: 1,
      result: { content: [{ type: "text", text: "{}" }] },
    });
    for (const file of [path, `${path}-wal`, `${path}-shm`, join(dir, "call-friction.key")]) {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    log.close();
  });

  it("returns the friction error class instead of redacting error_code", async () => {
    expect(redactSecrets({ error_code: "schema", code: "confirm_required" })).toEqual({
      error_code: "schema",
      code: "[REDACTED]",
    });
    const { runtime } = createTestRuntime(defaultFleetHandler);
    await callMcpTool(runtime, "door_lock", {});
    const log = await callMcpTool(runtime, "get_call_friction_log", { limit: 20 });
    expect(log.isError).toBe(false);
    expect(log.text).toContain("door_lock");
    expect(log.text).toMatch(/"error_code":"(schema|auth|empty|timeout|quota|other)"/);
    expect(log.text).not.toContain('"error_code":"[REDACTED]"');
  });

  it("prunes past the 40 MB watermark without wiping rows in daytime", async () => {
    const result = await fillAndPrune(false);
    expect(result.beforeRows).toBeGreaterThan(0);
    expect(result.afterRows).toBeGreaterThan(0);
    expect(result.afterRows).toBeLessThan(result.beforeRows);
    expect(result.beforeBytes).toBeGreaterThan(SIZE_WATERMARK_BYTES);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_HARD_CAP_BYTES);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_TARGET_BYTES + 1024 * 1024);
  }, 120_000);

  it("prunes past the 40 MB watermark without wiping rows in the rest window", async () => {
    const result = await fillAndPrune(true);
    expect(result.beforeRows).toBeGreaterThan(0);
    expect(result.afterRows).toBeGreaterThan(0);
    expect(result.afterRows).toBeLessThan(result.beforeRows);
    expect(result.beforeBytes).toBeGreaterThan(SIZE_WATERMARK_BYTES);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_HARD_CAP_BYTES);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_TARGET_BYTES + 1024 * 1024);
  }, 120_000);

  it("keeps rest-window combined size at or under 50 MB during fill and ends near 35 MB", async () => {
    const result = await fillThroughLog(true);
    expect(result.crossedWatermark).toBe(true);
    expect(result.peakBytes).toBeLessThanOrEqual(SIZE_HARD_CAP_BYTES);
    expect(result.afterRows).toBeGreaterThan(0);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_HARD_CAP_BYTES);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_TARGET_BYTES + 1024 * 1024);
  }, 180_000);

  it("keeps daytime combined size at or under 50 MB during fill and ends near 35 MB", async () => {
    const result = await fillThroughLog(false);
    expect(result.crossedWatermark).toBe(true);
    expect(result.peakBytes).toBeLessThanOrEqual(SIZE_HARD_CAP_BYTES);
    expect(result.afterRows).toBeGreaterThan(0);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_HARD_CAP_BYTES);
    expect(result.afterBytes).toBeLessThanOrEqual(SIZE_TARGET_BYTES + 1024 * 1024);
  }, 180_000);

  it("stores the HMAC key in the token directory when the log path is custom", async () => {
    const tokenDir = await mkdtemp(join(tmpdir(), "tfm-token-dir-"));
    const logDir = await mkdtemp(join(tmpdir(), "tfm-log-dir-"));
    const tokensFile = join(tokenDir, "tokens.json");
    const logPath = join(logDir, "custom-friction.sqlite");
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_TOKENS_FILE: tokensFile,
      TESLA_CALL_LOG_FILE: logPath,
    });
    await callMcpTool(runtime, "tesla_status", {});
    const keyPath = join(tokenDir, "call-friction.key");
    expect(existsSync(keyPath)).toBe(true);
    expect(existsSync(join(logDir, "call-friction.key"))).toBe(false);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    runtime.callLog.close();
  });
});

function plentyOfDisk(): { freeBytes: number; totalBytes: number } {
  return { freeBytes: 10 * 1024 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 * 1024 };
}

async function fillAndPrune(restWindow: boolean): Promise<{
  beforeRows: number;
  afterRows: number;
  beforeBytes: number;
  afterBytes: number;
}> {
  const dir = await mkdtemp(join(tmpdir(), restWindow ? "tfm-friction-rest-" : "tfm-friction-day-"));
  const path = join(dir, "call-friction.sqlite");
  const day = new Date("2026-12-28T20:00:00.000Z");
  const night = new Date("2026-12-29T05:00:00.000Z");
  const seed = new CallFrictionLog(path, () => day, plentyOfDisk, () => false);
  seed.record({
    tool: "tesla_status",
    args: {},
    durationMs: 1,
    result: { content: [{ type: "text", text: "{}" }] },
  });
  seed.close();
  fillPastWatermark(path);
  const log = new CallFrictionLog(path, () => (restWindow ? night : day), plentyOfDisk, () => restWindow);
  const beforeRows = log.rowCount();
  const beforeBytes = log.combinedBytes();
  log.maintain(!restWindow);
  const afterRows = log.rowCount();
  const afterBytes = log.combinedBytes();
  log.close();
  process.stdout.write(
    `${JSON.stringify({ window: restWindow ? "rest" : "day", beforeRows, afterRows, beforeBytes, afterBytes })}\n`,
  );
  return { beforeRows, afterRows, beforeBytes, afterBytes };
}

function fillPastWatermark(path: string): void {
  const db = new DatabaseSync(path);
  const insert = db.prepare(
    `INSERT INTO calls (ts, server, tool, args_hash, attempt_index, error_code, empty, duration_ms, client_id)
     VALUES (?, 'tesla-fleet-mcp', 'tesla_status', ?, 0, NULL, 0, 1, 'stdio')`,
  );
  const hash = "a".repeat(64);
  db.exec("BEGIN;");
  let inserted = 0;
  while (inserted < 400_000) {
    insert.run("2026-12-28T20:00:00.000Z", hash);
    inserted += 1;
    if (inserted % 5_000 === 0) {
      db.exec("COMMIT;");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const size = fileBytes(path) + fileBytes(`${path}-wal`) + fileBytes(`${path}-shm`);
      if (size > SIZE_HARD_CAP_BYTES + 2 * 1024 * 1024) {
        db.close();
        return;
      }
      db.exec("BEGIN;");
    }
  }
  db.exec("COMMIT;");
  db.close();
}

async function fillThroughLog(restWindow: boolean): Promise<{
  crossedWatermark: boolean;
  peakBytes: number;
  afterRows: number;
  afterBytes: number;
}> {
  const dir = await mkdtemp(join(tmpdir(), restWindow ? "tfm-friction-rest-fill-" : "tfm-friction-day-fill-"));
  const path = join(dir, "call-friction.sqlite");
  const day = new Date("2026-12-28T20:00:00.000Z");
  const night = new Date("2026-12-29T05:00:00.000Z");
  const log = new CallFrictionLog(path, () => (restWindow ? night : day), plentyOfDisk, () => restWindow);
  let crossedWatermark = false;
  for (let index = 0; index < 400_000; index += 1) {
    log.record({
      tool: "tesla_status",
      args: { n: index },
      durationMs: 1,
      result: { content: [{ type: "text", text: "{}" }] },
    });
    if (log.peakCombinedBytes() > SIZE_WATERMARK_BYTES) {
      crossedWatermark = true;
    }
    if (crossedWatermark && index > 1_000 && log.combinedBytes() <= SIZE_TARGET_BYTES + 1024 * 1024 && log.rowCount() > 0) {
      break;
    }
  }
  log.maintain(true);
  const afterRows = log.rowCount();
  const afterBytes = log.combinedBytes();
  const peakBytes = log.peakCombinedBytes();
  log.close();
  process.stdout.write(
    `${JSON.stringify({
      window: restWindow ? "rest-fill" : "day-fill",
      crossedWatermark,
      peakBytes,
      afterRows,
      afterBytes,
    })}\n`,
  );
  return { crossedWatermark, peakBytes, afterRows, afterBytes };
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

async function callMcpTool(
  runtime: ReturnType<typeof createTestRuntime>["runtime"],
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; structured?: Record<string, unknown> }> {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .map((item) => (item && typeof item === "object" && "text" in item ? String(item.text) : ""))
      .join("\n");
    return {
      isError: result.isError === true,
      text,
      ...(result.structuredContent && typeof result.structuredContent === "object"
        ? { structured: result.structuredContent as Record<string, unknown> }
        : {}),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

function postRaw(port: number, token: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
