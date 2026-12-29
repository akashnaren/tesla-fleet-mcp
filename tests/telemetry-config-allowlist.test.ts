import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { allowlistFromVehicles, filterAllowlistedData } from "../src/vehicle-allowlist.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

function fakeVin(serial: string): string {
  return ["5YJ3", "E1EA", "1KF", serial].join("");
}

const ALLOWED_VIN = fakeVin("000001");
const BLOCKED_VIN = fakeVin("000002");
const VIN_LIKE_IN_CA = fakeVin("000000");

const allowlist = allowlistFromVehicles(
  [
    {
      vin: ALLOWED_VIN,
      display_name: "Car A",
      id: "101",
      vehicle_id: "201",
      state: "online",
      access_type: "OWNER",
      api_version: 71,
    },
  ],
  [
    {
      vin: ALLOWED_VIN,
      display_name: "Car A",
      id: "101",
      vehicle_id: "201",
      state: "online",
      access_type: "OWNER",
      api_version: 71,
    },
    {
      vin: BLOCKED_VIN,
      display_name: "Car B",
      id: "102",
      vehicle_id: "202",
      state: "online",
      access_type: "OWNER",
      api_version: 71,
    },
  ],
);

function telemetryConfig(ca: string) {
  return {
    response: {
      synced: true,
      config: {
        hostname: "telemetry.test",
        ca,
        port: 443,
        fields: { Soc: { interval_seconds: 60 } },
      },
    },
  };
}

describe("telemetry config allowlist filter", () => {
  it("returns a telemetry config whose ca text contains a VIN-like substring", async () => {
    const ca = ["-----BEGIN CERTIFICATE-----", `MIIB${VIN_LIKE_IN_CA}FAKECERT`, "-----END CERTIFICATE-----"].join("\n");
    const filtered = filterAllowlistedData(telemetryConfig(ca), allowlist) as {
      response?: { synced?: boolean; config?: { hostname?: string; ca?: string; fields?: unknown } };
    };
    expect(filtered).not.toEqual({});
    expect(filtered.response?.synced).toBe(true);
    expect(filtered.response?.config?.hostname).toBe("telemetry.test");
    expect(filtered.response?.config?.fields).toEqual({ Soc: { interval_seconds: 60 } });
    expect(filtered.response?.config?.ca).toBeUndefined();
    expect(JSON.stringify(filtered)).not.toContain(VIN_LIKE_IN_CA);

    const { runtime, calls } = createTestRuntime(
      (call) => {
        if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
          return jsonResponse(telemetryConfig(ca));
        }
        return defaultFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: ALLOWED_VIN, TESLA_DEFAULT_VEHICLE: ALLOWED_VIN },
    );
    const text = await callTool(runtime, "fleet_telemetry_config_get", { vehicle: ALLOWED_VIN });
    expect(text).toContain("telemetry.test");
    expect(text).toContain("synced");
    expect(text).not.toContain(VIN_LIKE_IN_CA);
    expect(text).not.toContain("BEGIN CERTIFICATE");
    expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
  });

  it("still drops a disallowed VIN in a vin field", () => {
    const filtered = filterAllowlistedData(
      {
        response: [
          { vin: ALLOWED_VIN, hostname: "keep-allowed" },
          { vin: BLOCKED_VIN, hostname: "drop-blocked" },
        ],
      },
      allowlist,
    );
    const serialized = JSON.stringify(filtered);
    expect(serialized).toContain("keep-allowed");
    expect(serialized).toContain(ALLOWED_VIN);
    expect(serialized).not.toContain("drop-blocked");
    expect(serialized).not.toContain(BLOCKED_VIN);
  });
});

async function callTool(
  runtime: ReturnType<typeof createTestRuntime>["runtime"],
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ text: string }>;
    return content[0]?.text ?? "";
  } finally {
    await client.close();
    await server.close();
  }
}
