import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { fetchCachedVehicleData, fetchOnDemandVehicleData } from "../src/live-reads.js";
import { createMcpServer } from "../src/mcp/server.js";
import type { Runtime } from "../src/runtime.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";

async function connect(runtime: Runtime) {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ text: string }>;
    return { isError: result.isError === true, text: content[0]?.text ?? "" };
  };
  return { call };
}

describe("odometer monotonic store and service_data 404", () => {
  it("keeps the stored live odometer when a cached read reports a smaller value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-mono-"));
    let liveMiles = 11111.1;
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70 },
              vehicle_state: { odometer: liveMiles, locked: true },
            },
          });
        }
        if (call.url.includes("/vehicle_data_cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70, timestamp: Date.now() },
              vehicle_state: { odometer: 9999.9, locked: true, timestamp: Date.now() },
            },
          });
        }
        return defaultFleetHandler(call);
      },
      { TESLA_TOKENS_FILE: join(dir, "tokens.json"), TESLA_DEFAULT_VEHICLE: VIN },
    );
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(runtime, vehicle);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);
    const cached = await fetchCachedVehicleData(runtime, vehicle);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);
    expect(cached.odometer_miles).toBe(11111.1);
    expect(cached.odometer_source).toBe("last_live");
    liveMiles = 11000;
    await fetchOnDemandVehicleData(runtime, vehicle);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);
    liveMiles = 11112.4;
    await fetchOnDemandVehicleData(runtime, vehicle);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11112.4);
  });

  it("returns service_data_not_found when Tesla returns 404 for service_data", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/service_data")) {
        return jsonResponse({ error: "not found" }, 404);
      }
      return defaultFleetHandler(call);
    }, { TESLA_DEFAULT_VEHICLE: VIN });
    const { call } = await connect(runtime);
    const missing = await call("service_data", { vehicle: VIN });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("service_data_not_found");
    expect(missing.text).not.toContain("tesla_http_error");
  });
});
