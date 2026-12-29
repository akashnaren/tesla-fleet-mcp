import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

function fakeVin(serial: string): string {
  return ["5YJ3", "E1EA", "1KF", serial].join("");
}

const ALLOWED_VIN = fakeVin("000001");
const BLOCKED_VIN = fakeVin("000002");
const TOOLS = ["charging_history", "charging_sessions", "service_history"] as const;

function completeCertificate(body: string): string {
  return ["-----BEGIN CERTIFICATE-----", body, "-----END CERTIFICATE-----"].join("\n");
}

function telemetryConfig(iss: unknown, extra: Record<string, unknown> = {}) {
  return {
    response: {
      synced: true,
      config: {
        hostname: "telemetry.test",
        ca: completeCertificate("MIIBFAKECERT"),
        port: 443,
        fields: { Soc: { interval_seconds: 60 } },
        iss,
        aud: "com.tesla.fleet.TelemetryClient",
        ...extra,
      },
    },
  };
}

describe("telemetry config iss allowlist", () => {
  it("returns the allowed car config with iss and omits ca", async () => {
    const { runtime, calls } = createTestRuntime(
      (call) => {
        if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
          return jsonResponse(telemetryConfig(ALLOWED_VIN));
        }
        return defaultFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: ALLOWED_VIN, TESLA_DEFAULT_VEHICLE: ALLOWED_VIN },
    );
    const text = await callTool(runtime, "fleet_telemetry_config_get", { vehicle: ALLOWED_VIN });
    expect(text).toContain("telemetry.test");
    expect(text).toContain(ALLOWED_VIN);
    expect(text).toContain("synced");
    expect(text).not.toContain("BEGIN CERTIFICATE");
    expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
  });

  it("drops a disallowed dad VIN in iss", async () => {
    const text = await callTelemetry(telemetryConfig(BLOCKED_VIN), ALLOWED_VIN);
    expect(text).not.toContain("telemetry.test");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it("drops iss that holds another allowed car VIN", async () => {
    const text = await callTelemetry(telemetryConfig(BLOCKED_VIN), `${ALLOWED_VIN},${BLOCKED_VIN}`);
    expect(text).not.toContain("telemetry.test");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it("drops a disallowed VIN inside an object key", async () => {
    const text = await callTelemetry(
      telemetryConfig(ALLOWED_VIN, { [`owner-${BLOCKED_VIN}`]: { marker: "vin-key-attack" } }),
      ALLOWED_VIN,
    );
    expect(text).not.toContain("vin-key-attack");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it("drops a malformed iss", async () => {
    const text = await callTelemetry(telemetryConfig(`issuer-${ALLOWED_VIN}`), ALLOWED_VIN);
    expect(text).not.toContain("telemetry.test");
    expect(text).not.toContain(`issuer-${ALLOWED_VIN}`);
  });

  it("keeps current filtering when TESLA_ALLOWED_VINS is unset", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse(telemetryConfig(BLOCKED_VIN));
      }
      return defaultFleetHandler(call);
    });
    const text = await callTool(runtime, "fleet_telemetry_config_get", { vehicle: ALLOWED_VIN });
    expect(text).toContain(BLOCKED_VIN);
    expect(text).toContain("telemetry.test");
  });
});

describe("iss filtering unchanged on other read tools", () => {
  it.each(TOOLS)("%s still drops a disallowed VIN in iss", async (tool) => {
    const text = await callOtherTool(tool, { iss: BLOCKED_VIN, marker: "iss-attack-row" });
    expect(text).not.toContain("iss-attack-row");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it.each(TOOLS)("%s still returns an allowed row", async (tool) => {
    const text = await callOtherTool(tool, { marker: "allowed-row" });
    expect(text).toContain("allowed-row");
    expect(text).toContain(ALLOWED_VIN);
  });
});

async function callTelemetry(payload: unknown, allowedVins: string): Promise<string> {
  const { runtime, calls } = createTestRuntime(
    (call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse(payload);
      }
      return defaultFleetHandler(call);
    },
    { TESLA_ALLOWED_VINS: allowedVins, TESLA_DEFAULT_VEHICLE: ALLOWED_VIN },
  );
  const text = await callTool(runtime, "fleet_telemetry_config_get", { vehicle: ALLOWED_VIN });
  expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
  return text;
}

async function callOtherTool(tool: (typeof TOOLS)[number], extra: Record<string, unknown>): Promise<string> {
  const { runtime, calls } = createTestRuntime(
    (call) => {
      if (matchesTool(tool, call)) {
        return jsonResponse(otherPayload(tool, extra));
      }
      return defaultFleetHandler(call);
    },
    { TESLA_ALLOWED_VINS: ALLOWED_VIN, TESLA_DEFAULT_VEHICLE: ALLOWED_VIN },
  );
  const args = tool === "service_history" ? { vehicle: ALLOWED_VIN } : {};
  const text = await callTool(runtime, tool, args);
  expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
  return text;
}

function otherPayload(tool: (typeof TOOLS)[number], extra: Record<string, unknown>): unknown {
  switch (tool) {
    case "charging_history":
      return {
        response: {
          data: [
            {
              vin: ALLOWED_VIN,
              vehicle_id: 201,
              sessionId: "history-row",
              totalDue: 1.11,
              fees: [{ totalDue: 1.11, currencyCode: "USD" }],
              ...extra,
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
              session_id: "session-row",
              ...extra,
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
            service_visit_id: "service-row",
            ...extra,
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
