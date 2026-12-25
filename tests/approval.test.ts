import { afterEach, describe, expect, it } from "vitest";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { createTestRuntime, defaultFleetHandler, grantDadAccess } from "./helpers.js";

const HTTP_TOKEN = "http-secret-token";
const OWNER_VIN = "7SAYGDEE5PA042427";
const DAD_VIN = "7SAYGDEE1RF152509";
const APPROVAL_SECRET = "approval-secret-test";

async function mcpPost(port: number, token: string, body: unknown, sessionId?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function openSession(port: number): Promise<string> {
  const initialize = await mcpPost(port, HTTP_TOKEN, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  });
  const sessionId = initialize.headers.get("mcp-session-id");
  if (!sessionId) {
    throw new Error("initialize did not return mcp-session-id");
  }
  await mcpPost(port, HTTP_TOKEN, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
  return sessionId;
}

async function callTool(
  port: number,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const response = await mcpPost(
    port,
    HTTP_TOKEN,
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } },
    sessionId,
  );
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  return { isError: body.result?.isError === true, text: body.result?.content?.[0]?.text ?? "" };
}

describe("vehicle approval policy", () => {
  afterEach(() => {
    resetAuthRateLimiter();
  });

  it("lets the owner car run ordinary commands without confirm and blocks dad without approval", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
    });
    runtime.config.port = 0;
    runtime.config.mcpAuthToken = HTTP_TOKEN;
    runtime.config.allowSensitiveCommands = true;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port);
      const lock = await callTool(address.port, sessionId, "door_lock", { vehicle: OWNER_VIN });
      expect(lock.isError).toBe(false);

      const dad = await callTool(address.port, sessionId, "get_vehicle", { vehicle: DAD_VIN });
      expect(dad.isError).toBe(true);
      expect(dad.text).toMatch(/approval_required/);
      expect(dad.text).not.toContain(APPROVAL_SECRET);
      expect(calls.some((call) => call.url.includes(`/api/1/vehicles/${DAD_VIN}`) && !call.url.endsWith("/vehicles"))).toBe(
        false,
      );

      const trunk = await callTool(address.port, sessionId, "actuate_trunk", {
        vehicle: OWNER_VIN,
        which_trunk: "rear",
        confirm: true,
      });
      expect(trunk.isError).toBe(true);
      expect(trunk.text).toMatch(/approval_required/);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("rejects MCP bearer tokens on /approve and accepts the operator secret", async () => {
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
      const page = await fetch(`http://127.0.0.1:${address.port}/approve`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Approval secret");

      const forged = await fetch(`http://127.0.0.1:${address.port}/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${HTTP_TOKEN}`,
        },
        body: JSON.stringify({ secret: HTTP_TOKEN, action: "grant_vehicle", vin: DAD_VIN }),
      });
      expect(forged.status).toBe(401);

      const sessionId = await openSession(address.port);
      const denied = await callTool(address.port, sessionId, "get_vehicle_data_cached", { vehicle: DAD_VIN });
      expect(denied.isError).toBe(true);
      const requestId = JSON.parse(denied.text).details.request_id as string;

      const approved = await fetch(`http://127.0.0.1:${address.port}/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tesla-approval-secret": APPROVAL_SECRET,
        },
        body: JSON.stringify({ action: "approve_pending", request_id: requestId }),
      });
      expect(approved.status).toBe(200);

      const allowed = await callTool(address.port, sessionId, "get_vehicle_data_cached", { vehicle: DAD_VIN });
      expect(allowed.isError).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("consumes a one-time trunk grant and refuses a replay", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
    });
    runtime.config.port = 0;
    runtime.config.mcpAuthToken = HTTP_TOKEN;
    runtime.config.allowSensitiveCommands = true;
    await runtime.approvals.grantCommand(OWNER_VIN, "actuate_trunk", { which_trunk: "rear" });
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const sessionId = await openSession(address.port);
      const first = await callTool(address.port, sessionId, "actuate_trunk", {
        vehicle: OWNER_VIN,
        which_trunk: "rear",
      });
      expect(first.isError).toBe(false);
      const second = await callTool(address.port, sessionId, "actuate_trunk", {
        vehicle: OWNER_VIN,
        which_trunk: "rear",
      });
      expect(second.isError).toBe(true);
      expect(second.text).toMatch(/approval_required/);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("does not treat a dad vehicle grant as trunk approval", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
    });
    await grantDadAccess(runtime);
    await expect(runtime.approvals.assertCommand(DAD_VIN, "actuate_trunk", { which_trunk: "rear" })).rejects.toMatchObject({
      code: "approval_required",
    });
    await expect(runtime.approvals.assertReadable(DAD_VIN, "get_vehicle")).resolves.toBeUndefined();
  });
});
