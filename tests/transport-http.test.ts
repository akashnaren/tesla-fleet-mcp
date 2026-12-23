import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { createTestRuntime, defaultFleetHandler } from "./helpers.js";

const HTTP_TOKEN = "http-secret-token";

async function mcpPost(port: number, token: string | undefined, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("streamable HTTP transport", () => {
  afterEach(() => {
    resetAuthRateLimiter();
  });

  it("serves health, rejects missing auth, and handles initialize, tools/list, and tools/call", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
    });
    runtime.config.port = 0;
    runtime.config.mcpAuthToken = HTTP_TOKEN;

    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true });

      const unauthorized = await mcpPost(address.port, undefined, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      });
      expect(unauthorized.status).toBe(401);

      const initialize = await mcpPost(address.port, HTTP_TOKEN, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      });
      expect(initialize.status).toBe(200);
      const initializeBody = (await initialize.json()) as { result?: { serverInfo?: { name?: string } } };
      expect(initializeBody.result?.serverInfo?.name).toBe("tesla-fleet");

      const listed = await mcpPost(address.port, HTTP_TOKEN, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      });
      const listedBody = (await listed.json()) as { result?: { tools?: Array<{ name: string }> } };
      const names = listedBody.result?.tools?.map((tool) => tool.name) ?? [];
      expect(names).toContain("tesla_status");
      expect(names).toContain("list_vehicles");
      expect(names).toContain("door_unlock");

      const called = await mcpPost(address.port, HTTP_TOKEN, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_vehicles", arguments: {} },
      });
      const calledBody = (await called.json()) as { result?: { content?: Array<{ text?: string }> } };
      const text = calledBody.result?.content?.[0]?.text ?? "";
      expect(text).toContain("5YJ3E1EA1KF000001");
      expect(text).not.toContain("access-token-value");
      expect(text).not.toContain("super-secret-client");

      const blocked = await mcpPost(address.port, HTTP_TOKEN, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "door_lock", arguments: { vehicle: "5YJ3E1EA1KF000001" } },
      });
      const blockedBody = (await blocked.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(blockedBody.result?.isError).toBe(true);
      expect(blockedBody.result?.content?.[0]?.text).toContain("confirm: true");

      const confirmed = await mcpPost(address.port, HTTP_TOKEN, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "door_lock", arguments: { vehicle: "Model Y", confirm: true } },
      });
      const confirmedBody = (await confirmed.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(confirmedBody.result?.isError).not.toBe(true);
      expect(confirmedBody.result?.content?.[0]?.text).toContain("5YJ3E1EA1KF000001");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("rejects missing or short MCP_AUTH_TOKEN at startup", async () => {
    const missing = createTestRuntime(defaultFleetHandler, { MCP_TRANSPORT: "http" });
    missing.runtime.config.mcpAuthToken = undefined;
    await expect(startHttp(missing.runtime)).rejects.toMatchObject({ code: "missing_mcp_auth_token" });

    const short = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: "http-secret",
    });
    short.runtime.config.port = 0;
    short.runtime.config.mcpAuthToken = "http-secret";
    await expect(startHttp(short.runtime)).rejects.toMatchObject({ code: "short_mcp_auth_token" });
  });

  it("rejects a wrong bearer token, malformed JSON, and a forbidden Host", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
    });
    runtime.config.port = 0;
    runtime.config.mcpAuthToken = HTTP_TOKEN;

    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      const wrong = await mcpPost(address.port, "wrong-token-value", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      });
      expect(wrong.status).toBe(401);

      const malformed = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${HTTP_TOKEN}`,
        },
        body: "{not-json",
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ error: "invalid_json" });

      const forbidden = await rawPost(address.port, {
        host: "evil.example",
        authorization: `Bearer ${HTTP_TOKEN}`,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(forbidden.status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

function rawPost(
  port: number,
  input: { host: string; authorization: string; body: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          host: input.host,
          "content-type": "application/json",
          authorization: input.authorization,
          "content-length": Buffer.byteLength(input.body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    req.write(input.body);
    req.end();
  });
}
