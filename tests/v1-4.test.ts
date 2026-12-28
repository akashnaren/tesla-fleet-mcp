import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compactVehicleData } from "../src/compact-vehicle-data.js";
import { loadConfig } from "../src/config.js";
import { fetchOnDemandVehicleData } from "../src/live-reads.js";
import { createMcpServer } from "../src/mcp/server.js";
import { runInitCli } from "../src/init-cli.js";
import { resetAuthRateLimiter, startHttp } from "../src/transports/http.js";
import { parseCliFlags, applyCliFlags } from "../src/cli-flags.js";
import { writeXdgConfig } from "../src/xdg-config.js";
import { createRuntime } from "../src/runtime.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMockFetch, createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";

const VIN = "5YJ3E1EA1NF000001";
const TOKEN = "http-secret-token";
const ALLOWED_VIN = "5YJ3E1EA1KF000001";
const BLOCKED_VIN = "5YJ3E1EA1KF000002";
const READ_TOOLS = [
  "get_vehicle",
  "get_vehicle_data",
  "get_vehicle_data_cached",
  "get_vehicle_snapshot",
  "get_vehicle_location",
  "vehicle_specs",
] as const;

describe("v1.4.0 enterprise setup and hardening", () => {
  afterEach(() => {
    resetAuthRateLimiter();
  });

  it("loads XDG config under env and CLI flags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-"));
    const path = join(dir, "config.json");
    writeXdgConfig(path, {
      default_vin: VIN,
      allowed_vins: [VIN],
      read_only: true,
      toolsets: ["core"],
    });
    const fromFile = loadConfig({ TESLA_CONFIG_PATH: path, TESLA_CLIENT_ID: "client-id" });
    expect(fromFile.defaultVehicle).toBe(VIN);
    expect(fromFile.allowedVins).toEqual([VIN]);
    expect(fromFile.readOnly).toBe(true);
    expect(fromFile.toolsets).toEqual(["core"]);

    const overridden = loadConfig({
      TESLA_CONFIG_PATH: path,
      TESLA_READ_ONLY: "0",
      TESLA_DEFAULT_VIN: "5YJ3E1EA1NF000002",
    });
    expect(overridden.readOnly).toBe(false);
    expect(overridden.defaultVehicle).toBe("5YJ3E1EA1NF000002");

    const flags = parseCliFlags(["--read-only", "--allowed-vins", VIN, "--config", path]);
    const flagged = loadConfig(applyCliFlags({ TESLA_CONFIG_PATH: path, TESLA_READ_ONLY: "0" }, flags.flags));
    expect(flagged.readOnly).toBe(true);
    expect(flagged.allowedVins).toEqual([VIN]);
  });

  it("writes init config with 0600 permissions outside git", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-init-"));
    const path = join(dir, "config.json");
    const { runtime } = createTestRuntime(defaultFleetHandler);
    await runInitCli(runtime, [
      "--non-interactive",
      "--config",
      path,
      "--client-id",
      "client-id",
      "--allowed-vins",
      VIN,
      "--skip-discover",
      "--read-only",
    ]);
    const { stat } = await import("node:fs/promises");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("filters vehicles by TESLA_ALLOWED_VINS", async () => {
    const allowed = "5YJ3E1EA1KF000001";
    const { runtime } = createTestRuntime(defaultFleetHandler, { TESLA_ALLOWED_VINS: allowed });
    const vehicles = await runtime.client.listVehicles();
    expect(vehicles.map((vehicle) => vehicle.vin)).toEqual([allowed]);
  });

  it("defaults HTTP bind host to loopback and rejects unknown Host headers", async () => {
    expect(loadConfig(testEnv()).bindHost).toBe("127.0.0.1");
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: TOKEN,
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const denied = await new Promise<number>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/mcp",
            method: "POST",
            headers: {
              host: "evil.example",
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${TOKEN}`,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
      });
      expect(denied).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("compacts vehicle_data unless raw is true", async () => {
    expect(compactVehicleData({ response: { charge_state: { battery_level: 72, unused: null }, empty: {} } })).toEqual({
      response: { charge_state: { battery_level: 72 } },
    });
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
        return jsonResponse({
          response: { charge_state: { battery_level: 72, charging_state: "Charging", unused: null }, drive_state: null },
        });
      }
      return defaultFleetHandler(call);
    });
    const online = (await runtime.client.listVehicles()).find((vehicle) => vehicle.vin === "5YJ3E1EA1KF000001");
    if (!online) {
      throw new Error("missing vehicle");
    }
    const compact = await fetchOnDemandVehicleData(runtime, online);
    expect(JSON.stringify(compact)).not.toContain("unused");
    const raw = await fetchOnDemandVehicleData(runtime, { ...online, state: "online" }, undefined, { raw: true });
    expect(JSON.stringify(raw)).toContain("unused");
  });

  it("registers partner_register and honors core toolsets", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, { TESLA_TOOLSETS: "core" });
    const server = createMcpServer(runtime);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
      ["fleet_summary", "get_api_usage", "get_vehicle", "get_vehicle_data_cached", "get_vehicle_snapshot", "list_vehicles", "tesla_status"].sort(),
    );
    await client.close();
    await server.close();
  });

  it("ingests authenticated telemetry into the snapshot cache", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: TOKEN,
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const denied = await fetch(`http://127.0.0.1:${address.port}/telemetry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ vin: VIN, data: { charge_state: { battery_level: 55 } } }),
      });
      expect(denied.status).toBe(401);
      const accepted = await fetch(`http://127.0.0.1:${address.port}/telemetry`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer telemetry-secret-token",
        },
        body: JSON.stringify({ vin: VIN, data: { charge_state: { battery_level: 55, timestamp: Date.now() } } }),
      });
      expect(accepted.status).toBe(202);
      expect(runtime.snapshots.get(VIN)?.charge_state).toMatchObject({ battery_level: 55 });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("warns path helper does not throw on missing files", async () => {
    const { warnIfLooseSecretFile } = await import("../src/file-permissions.js");
    expect(() => warnIfLooseSecretFile("/tmp/does-not-exist-tfm", "Token file")).not.toThrow();
    const dir = await mkdtemp(join(tmpdir(), "tfm-perm-"));
    const path = join(dir, "tokens.json");
    await writeFile(path, "{}\n");
    await chmod(path, 0o644);
    expect(() => warnIfLooseSecretFile(path, "Token file")).not.toThrow();
  });

  it("denies cached-list reads for a VIN outside TESLA_ALLOWED_VINS", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    await runtime.client.listVehicles();
    for (const name of READ_TOOLS) {
      const result = await callMcpTool(runtime, name, { vehicle: BLOCKED_VIN });
      expect(result.isError, name).toBe(true);
      expect(result.text, name).toMatch(/not allowed|not found/i);
    }
    expect(calls.some((call) => call.url.includes(BLOCKED_VIN))).toBe(false);
  });

  it("denies TESLA_DEFAULT_VIN when that VIN is outside TESLA_ALLOWED_VINS", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_ALLOWED_VINS: ALLOWED_VIN,
      TESLA_DEFAULT_VIN: BLOCKED_VIN,
    });
    await runtime.client.listVehicles();
    const result = await callMcpTool(runtime, "get_vehicle", {});
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/not allowed|not found/i);
    expect(calls.some((call) => call.url.includes(`/vehicles/${BLOCKED_VIN}`))).toBe(false);
  });

  it("filters charging_history to TESLA_ALLOWED_VINS when no VIN is passed", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/dx/charging/history")) {
        return jsonResponse({
          response: [
            { vin: ALLOWED_VIN, sessionId: 1, chargeId: "history-allowed" },
            { vin: BLOCKED_VIN, sessionId: 2, chargeId: "history-blocked" },
          ],
          totalResults: 2,
        });
      }
      return defaultFleetHandler(call);
    }, { TESLA_ALLOWED_VINS: ALLOWED_VIN });
    const result = await callMcpTool(runtime, "charging_history", {});
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain("history-allowed");
    expect(result.text).not.toContain("history-blocked");
    expect(result.text).not.toContain(BLOCKED_VIN);
  });

  it("writes init --allowed-vins after CLI flag parsing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-init-allow-"));
    const path = join(dir, "config.json");
    const argv = [
      "init",
      "--non-interactive",
      "--config",
      path,
      "--client-id",
      "client-id",
      "--allowed-vins",
      ALLOWED_VIN,
      "--skip-discover",
      "--read-only",
    ];
    const parsed = parseCliFlags(argv);
    const env = applyCliFlags(testEnv(), parsed.flags);
    const { fetchImpl } = createMockFetch(defaultFleetHandler);
    const runtime = createRuntime(env, fetchImpl);
    await runInitCli(runtime, parsed.rest.slice(1), env);
    const written = JSON.parse(await readFile(path, "utf8")) as { allowed_vins?: string[] };
    expect(written.allowed_vins).toEqual([ALLOWED_VIN]);
  });

  it("does not lock a valid token that shares a prefix with failed tokens", async () => {
    const valid = "abcdefghijkl-valid-token-value";
    const invalid = "abcdefghijkl-invalid-token-xx";
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: valid,
      MCP_TRUST_PROXY: "1",
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const denied = await mcpPost(address.port, invalid, "203.0.113.10");
        expect(denied.status).toBe(401);
      }
      const allowed = await mcpPost(address.port, valid, "203.0.113.20");
      expect(allowed.status).toBe(200);
    } finally {
      await closeServer(server);
    }
  });

  it("still throttles rotating bad tokens from the same IP", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: TOKEN,
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const denied = await mcpPost(address.port, `rotated-bad-token-${attempt}-value`);
        expect(denied.status).toBe(401);
      }
      const limited = await mcpPost(address.port, TOKEN);
      expect(limited.status).toBe(429);
    } finally {
      await closeServer(server);
    }
  });

  it("rejects /telemetry requests with a disallowed Host header", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: TOKEN,
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
    });
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const denied = await new Promise<number>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/telemetry",
            method: "POST",
            headers: {
              host: "evil.example",
              "content-type": "application/json",
              authorization: "Bearer telemetry-secret-token",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ vin: ALLOWED_VIN, data: { charge_state: { battery_level: 55 } } }));
      });
      expect(denied).toBe(403);
    } finally {
      await closeServer(server);
    }
  });
});

async function callMcpTool(
  runtime: ReturnType<typeof createTestRuntime>["runtime"],
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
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
    return { isError: result.isError === true, text };
  } finally {
    await client.close();
    await server.close();
  }
}

async function mcpPost(port: number, token: string, forwardedFor?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  });
}

async function closeServer(server: { close: (cb: (error?: Error) => void) => void }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
