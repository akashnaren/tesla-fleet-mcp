import { mkdtemp, readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallFrictionLog, hashArgs } from "../src/call-friction-log.js";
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
    expect(listed.entries).toHaveLength(1);
    expect(listed.entries[0]?.args_hash).toBe(hashArgs({ vehicle: "Daily", authorization: "Bearer secret-token", refresh_token: SECRET }));
    expect(listed.entries[0]?.args_hash).toHaveLength(64);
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
});

function plentyOfDisk(): { freeBytes: number; totalBytes: number } {
  return { freeBytes: 10 * 1024 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 * 1024 };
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
