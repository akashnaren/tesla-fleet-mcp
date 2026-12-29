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

const TOOLS = [
  "fleet_telemetry_config_get",
  "charging_history",
  "charging_sessions",
  "service_history",
] as const;

function completeCertificate(body: string): string {
  return ["-----BEGIN CERTIFICATE-----", body, "-----END CERTIFICATE-----"].join("\n");
}

function telemetryConfig(ca: unknown) {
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
    const ca = completeCertificate(`MIIB${VIN_LIKE_IN_CA}FAKECERT`);
    const filtered = filterAllowlistedData(telemetryConfig(ca), allowlist, "telemetry_config") as {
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

describe("allowlist VIN attacks across read tools", () => {
  it.each(TOOLS)("%s drops a ca object that contains a disallowed VIN", async (tool) => {
    const text = await callAttackTool(tool, {
      ca: { vin: BLOCKED_VIN, note: "ca-object-attack" },
    });
    expect(text).not.toContain("ca-object-attack");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it.each(TOOLS)("%s drops a BEGIN marker in another field with a disallowed VIN", async (tool) => {
    const text = await callAttackTool(tool, {
      note: `-----BEGIN ${BLOCKED_VIN}`,
      marker: "begin-marker-attack",
    });
    expect(text).not.toContain("begin-marker-attack");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it.each(TOOLS)("%s drops a PEM at a path other than response.config.ca", async (tool) => {
    const text = await callAttackTool(tool, {
      pem: completeCertificate(`MIIB${BLOCKED_VIN}OTHERPATH`),
      marker: "pem-path-attack",
    });
    expect(text).not.toContain("pem-path-attack");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it.each(TOOLS)("%s drops a disallowed VIN inside an object key", async (tool) => {
    const text = await callAttackTool(tool, {
      [`owner-${BLOCKED_VIN}`]: { marker: "vin-key-attack" },
    });
    expect(text).not.toContain("vin-key-attack");
    expect(text).not.toContain(BLOCKED_VIN);
  });
});

async function callAttackTool(tool: (typeof TOOLS)[number], attack: Record<string, unknown>): Promise<string> {
  const payload = attackPayload(tool, attack);
  const { runtime, calls } = createTestRuntime(
    (call) => {
      if (matchesTool(tool, call)) {
        return jsonResponse(payload);
      }
      return defaultFleetHandler(call);
    },
    { TESLA_ALLOWED_VINS: ALLOWED_VIN, TESLA_DEFAULT_VEHICLE: ALLOWED_VIN },
  );
  const args = tool === "charging_history" || tool === "charging_sessions" ? {} : { vehicle: ALLOWED_VIN };
  const text = await callTool(runtime, tool, args);
  expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
  return text;
}

function attackPayload(tool: (typeof TOOLS)[number], attack: Record<string, unknown>): unknown {
  switch (tool) {
    case "fleet_telemetry_config_get":
      return {
        response: {
          synced: true,
          marker: "telemetry-attack-row",
          config: {
            hostname: "telemetry.test",
            port: 443,
            fields: { Soc: { interval_seconds: 60 } },
            ...attack,
          },
        },
      };
    case "charging_history":
      return {
        response: {
          data: [
            {
              vin: ALLOWED_VIN,
              vehicle_id: 201,
              sessionId: "attack-history-row",
              totalDue: 1.11,
              fees: [{ totalDue: 1.11, currencyCode: "USD" }],
              ...attack,
            },
          ],
          totalResults: 1,
        },
      };
    case "charging_sessions":
      return {
        response: {
          data: [
            {
              vin: ALLOWED_VIN,
              vehicle_id: 201,
              session_id: "attack-session-row",
              ...attack,
            },
          ],
          total: 1,
        },
      };
    case "service_history":
      return {
        response: [
          {
            vin: ALLOWED_VIN,
            service_visit_id: "attack-service-row",
            ...attack,
          },
        ],
      };
    default: {
      const exhaustive: never = tool;
      throw new Error(`Unhandled tool ${exhaustive}`);
    }
  }
}

function matchesTool(tool: (typeof TOOLS)[number], call: { url: string; method: string }): boolean {
  if (call.method !== "GET") {
    return false;
  }
  switch (tool) {
    case "fleet_telemetry_config_get":
      return call.url.includes("/fleet_telemetry_config");
    case "charging_history":
      return call.url.includes("/dx/charging/history");
    case "charging_sessions":
      return call.url.includes("/dx/charging/sessions");
    case "service_history":
      return call.url.includes("/service_history") && !/\/service_history\/[^/?]+/.test(call.url);
    default: {
      const exhaustive: never = tool;
      throw new Error(`Unhandled tool ${exhaustive}`);
    }
  }
}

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
