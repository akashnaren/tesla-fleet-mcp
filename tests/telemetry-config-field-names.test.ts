import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function completeCertificate(body: string): string {
  return ["-----BEGIN CERTIFICATE-----", body, "-----END CERTIFICATE-----"].join("\n");
}

function issuerKey(): string {
  const bytes = Buffer.alloc(65, 7);
  bytes[0] = 0x04;
  const encoded = bytes.toString("base64");
  if (encoded.length !== 88 || !encoded.endsWith("=") || encoded.endsWith("==")) {
    throw new Error("synthetic issuer key must be 88 characters with one padding mark");
  }
  return encoded;
}

function realisticConfig(fields: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    response: {
      synced: true,
      limit_reached: false,
      key_paired: true,
      config: {
        hostname: "telemetry.example.test",
        ca: completeCertificate("MIIBFAKECERTBODY"),
        port: 443,
        exp: 1893456000,
        prefer_typed: true,
        delivery_policy: "latest",
        fields,
        alert_types: ["service"],
        iss: issuerKey(),
        aud: "com.tesla.fleet.TelemetryClient",
        ...extra,
      },
    },
  };
}

describe("telemetry config field names", () => {
  it("keeps a realistic config whose field names contain VIN-shaped text", async () => {
    const { text } = await callTelemetry(
      realisticConfig({
        Soc: { interval_seconds: 60 },
        FastChargerPresent: { interval_seconds: 60 },
        PassengerSeatBelt: { interval_seconds: 30 },
        TpmsLastSeenPressureTimeFl: { interval_seconds: 60 },
      }),
    );
    const body = JSON.parse(text) as {
      response: { config: { hostname: string; port: number; fields: Record<string, unknown>; iss?: unknown; ca?: unknown } };
    };
    expect(body.response.config.hostname).toBe("telemetry.example.test");
    expect(body.response.config.port).toBe(443);
    expect(Object.keys(body.response.config.fields).sort()).toEqual([
      "FastChargerPresent",
      "PassengerSeatBelt",
      "Soc",
      "TpmsLastSeenPressureTimeFl",
    ]);
    expect(body.response.config.iss).toBeUndefined();
    expect(body.response.config.ca).toBeUndefined();
    expect(text).not.toContain(ALLOWED_VIN);
    expect(text).not.toContain("BEGIN CERTIFICATE");
  });

  it("still drops a config whose field key is a disallowed VIN", async () => {
    const { text, log } = await callTelemetry(
      realisticConfig({
        Soc: { interval_seconds: 60 },
        [BLOCKED_VIN]: { interval_seconds: 60 },
      }),
    );
    expect(text).toBe("{}");
    expect(text).not.toContain(BLOCKED_VIN);
    expect(text).not.toContain("telemetry.example.test");
    expect(log).toContain("record_dropped_disallowed_vin");
    expect(log).toContain("config_blank");
    expect(log).not.toContain(BLOCKED_VIN);
    expect(log).not.toContain(ALLOWED_VIN);
    expect(log).not.toContain("Soc");
  });

  it("still drops a disallowed VIN written as a field value", async () => {
    const { text, log } = await callTelemetry(
      realisticConfig({
        Soc: { interval_seconds: 60, note: BLOCKED_VIN },
      }),
    );
    expect(text).not.toContain(BLOCKED_VIN);
    expect(text).not.toContain("telemetry.example.test");
    expect(log).toContain("config_blank");
    expect(log).not.toContain(BLOCKED_VIN);
  });
});

async function callTelemetry(payload: unknown): Promise<{ text: string; log: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tesla-telemetry-filter-"));
  const auditFile = join(dir, "command-audit.jsonl");
  const { runtime, calls } = createTestRuntime(
    (call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse(payload);
      }
      return defaultFleetHandler(call);
    },
    {
      TESLA_ALLOWED_VINS: ALLOWED_VIN,
      TESLA_DEFAULT_VEHICLE: ALLOWED_VIN,
      TESLA_AUDIT_FILE: auditFile,
    },
  );
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "fleet_telemetry_config_get", arguments: { vehicle: ALLOWED_VIN } });
    const content = result.content as Array<{ text: string }>;
    expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
    let log = "";
    try {
      log = await readFile(join(dir, "telemetry-filter.jsonl"), "utf8");
    } catch {
      log = "";
    }
    return { text: content[0]?.text ?? "", log };
  } finally {
    await client.close();
    await server.close();
  }
}
