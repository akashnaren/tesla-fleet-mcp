import { chmod, mkdtemp, writeFile } from "node:fs/promises";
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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";

const VIN = "5YJ3E1EA1NF000001";
const TOKEN = "http-secret-token";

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
});
