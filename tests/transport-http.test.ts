import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { createTestRuntime, defaultFleetHandler } from "./helpers.js";

const HTTP_TOKEN = "http-secret-token";

async function mcpPost(
  port: number,
  token: string | undefined,
  body: unknown,
  sessionId?: string,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function openSession(port: number, token: string): Promise<string> {
  const initialize = await mcpPost(port, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  });
  const sessionId = initialize.headers.get("mcp-session-id");
  if (!sessionId) {
    throw new Error("initialize did not return mcp-session-id");
  }
  return sessionId;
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
      const sessionId = initialize.headers.get("mcp-session-id") ?? undefined;
      expect(sessionId).toBeTruthy();
      const initializeBody = (await initialize.json()) as { result?: { serverInfo?: { name?: string } } };
      expect(initializeBody.result?.serverInfo?.name).toBe("tesla-fleet");

      const listed = await mcpPost(
        address.port,
        HTTP_TOKEN,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        },
        sessionId,
      );
      const listedBody = (await listed.json()) as { result?: { tools?: Array<{ name: string }> } };
      const names = listedBody.result?.tools?.map((tool) => tool.name) ?? [];
      expect(names).toContain("tesla_status");
      expect(names).toContain("list_vehicles");
      expect(names).toContain("door_unlock");

      const called = await mcpPost(
        address.port,
        HTTP_TOKEN,
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_vehicles", arguments: {} },
        },
        sessionId,
      );
      const calledBody = (await called.json()) as { result?: { content?: Array<{ text?: string }> } };
      const text = calledBody.result?.content?.[0]?.text ?? "";
      expect(text).toContain("5YJ3E1EA1KF000001");
      expect(text).not.toContain("access-token-value");
      expect(text).not.toContain("super-secret-client");

      const blocked = await mcpPost(
        address.port,
        HTTP_TOKEN,
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "door_lock", arguments: { vehicle: "5YJ3E1EA1KF000001" } },
        },
        sessionId,
      );
      const blockedBody = (await blocked.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(blockedBody.result?.isError).toBe(true);
      expect(blockedBody.result?.content?.[0]?.text).toContain("confirm: true");

      const confirmed = await mcpPost(
        address.port,
        HTTP_TOKEN,
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "door_lock", arguments: { vehicle: "Model Y", confirm: true } },
        },
        sessionId,
      );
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

  it("accepts MCP_AUTH_TOKEN fallback and per-client tokens, and binds sessions to one client", async () => {
    const familyToken = "family-token-value";
    const ownerToken = "owner-token-value1";
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
      MCP_AUTH_TOKENS: JSON.stringify([
        { id: "family-phone", token: familyToken, default_vehicle: "5YJ3E1EA1KF000002", read_only: true },
        { id: "owner-laptop", token: ownerToken, default_vehicle: "5YJ3E1EA1KF000001" },
      ]),
      TESLA_DEFAULT_VEHICLE: "5YJ3E1EA1KF000001",
    });
    runtime.config.port = 0;

    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      const fallbackSession = await openSession(address.port, HTTP_TOKEN);
      const familySession = await openSession(address.port, familyToken);
      const ownerSession = await openSession(address.port, ownerToken);

      const familyVehicle = await mcpPost(
        address.port,
        familyToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_vehicle", arguments: {} } },
        familySession,
      );
      const familyText =
        ((await familyVehicle.json()) as { result?: { content?: Array<{ text?: string }> } }).result?.content?.[0]?.text ??
        "";
      expect(familyText).toContain("5YJ3E1EA1KF000002");

      const ownerVehicle = await mcpPost(
        address.port,
        ownerToken,
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_vehicle", arguments: {} } },
        ownerSession,
      );
      const ownerText =
        ((await ownerVehicle.json()) as { result?: { content?: Array<{ text?: string }> } }).result?.content?.[0]?.text ??
        "";
      expect(ownerText).toContain("5YJ3E1EA1KF000001");

      const stolen = await mcpPost(
        address.port,
        ownerToken,
        { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
        familySession,
      );
      expect(stolen.status).toBe(401);

      const familyWrite = await mcpPost(
        address.port,
        familyToken,
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "door_lock", arguments: { confirm: true } },
        },
        familySession,
      );
      const familyWriteBody = (await familyWrite.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(familyWriteBody.result?.isError).toBe(true);
      expect(familyWriteBody.result?.content?.[0]?.text).toMatch(/read-only|TESLA_READ_ONLY/);

      const fallbackList = await mcpPost(
        address.port,
        HTTP_TOKEN,
        { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
        fallbackSession,
      );
      expect(fallbackList.status).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("allows a configured public Host and ignores spoofed proxy IPs unless MCP_TRUST_PROXY is set", async () => {
    const untrusted = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
      MCP_ALLOWED_ORIGINS: "mcp.example.com",
    });
    untrusted.runtime.config.port = 0;
    const untrustedServer = await startHttp(untrusted.runtime);
    const untrustedAddress = untrustedServer.address();
    if (!untrustedAddress || typeof untrustedAddress === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      const allowed = await rawPost(untrustedAddress.port, {
        host: "mcp.example.com",
        authorization: `Bearer ${HTTP_TOKEN}`,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
        }),
      });
      expect(allowed.status).toBe(200);

      for (let i = 0; i < 10; i += 1) {
        await rawPost(untrustedAddress.port, {
          host: "mcp.example.com",
          authorization: "Bearer wrong-token-value",
          forwardedFor: `203.0.113.${i + 1}`,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
      }
      const blocked = await rawPost(untrustedAddress.port, {
        host: "mcp.example.com",
        authorization: "Bearer wrong-token-value",
        forwardedFor: "203.0.113.99",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(blocked.status).toBe(429);
    } finally {
      await new Promise<void>((resolve, reject) => {
        untrustedServer.close((error) => (error ? reject(error) : resolve()));
      });
    }

    resetAuthRateLimiter();
    const trusted = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
      MCP_ALLOWED_ORIGINS: "mcp.example.com",
      MCP_TRUST_PROXY: "1",
    });
    trusted.runtime.config.port = 0;
    const trustedServer = await startHttp(trusted.runtime);
    const trustedAddress = trustedServer.address();
    if (!trustedAddress || typeof trustedAddress === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      for (let i = 0; i < 10; i += 1) {
        await rawPost(trustedAddress.port, {
          host: "mcp.example.com",
          authorization: "Bearer wrong-token-value",
          forwardedFor: "203.0.113.10",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
      }
      const sameClient = await rawPost(trustedAddress.port, {
        host: "mcp.example.com",
        authorization: "Bearer wrong-token-value",
        forwardedFor: "203.0.113.10",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(sameClient.status).toBe(429);

      const otherClient = await rawPost(trustedAddress.port, {
        host: "mcp.example.com",
        authorization: "Bearer wrong-token-value",
        forwardedFor: "203.0.113.11",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(otherClient.status).toBe(401);
    } finally {
      await new Promise<void>((resolve, reject) => {
        trustedServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("lets only the session owner DELETE /mcp and expires idle or overflow sessions", async () => {
    const ownerToken = "owner-token-value1";
    const otherToken = "other-token-value1";
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKENS: JSON.stringify([
        { id: "owner-laptop", token: ownerToken },
        { id: "family-phone", token: otherToken },
      ]),
      MCP_SESSION_IDLE_TTL_MS: "40",
      MCP_SESSION_MAX: "1",
    });
    runtime.config.port = 0;

    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }

    try {
      const ownerSession = await openSession(address.port, ownerToken);
      const stolenDelete = await mcpDelete(address.port, otherToken, ownerSession);
      expect(stolenDelete.status).toBe(401);

      const ownerDelete = await mcpDelete(address.port, ownerToken, ownerSession);
      expect(ownerDelete.status).toBe(200);

      const afterDelete = await mcpPost(
        address.port,
        ownerToken,
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        ownerSession,
      );
      expect(afterDelete.status).toBe(401);

      const idleSession = await openSession(address.port, ownerToken);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const expired = await mcpPost(
        address.port,
        ownerToken,
        { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
        idleSession,
      );
      expect(expired.status).toBe(401);

      const first = await openSession(address.port, ownerToken);
      const overflow = await mcpPost(address.port, otherToken, {
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      });
      expect(overflow.status).toBe(503);
      const kept = await mcpPost(
        address.port,
        ownerToken,
        { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
        first,
      );
      expect(kept.status).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

async function mcpDelete(port: number, token: string, sessionId: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${token}`,
      "mcp-session-id": sessionId,
    },
  });
}

function rawPost(
  port: number,
  input: { host: string; authorization: string; body: string; forwardedFor?: string },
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
          accept: "application/json, text/event-stream",
          authorization: input.authorization,
          "content-length": Buffer.byteLength(input.body),
          ...(input.forwardedFor ? { "x-forwarded-for": input.forwardedFor } : {}),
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
