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
const VIN_LIKE_IN_KEY = fakeVin("000000");

function completeCertificate(body: string): string {
  return ["-----BEGIN CERTIFICATE-----", body, "-----END CERTIFICATE-----"].join("\n");
}

function issuerKey(fill: number, embed?: string): string {
  const bytes = Buffer.alloc(64, fill);
  if (embed) {
    bytes.write(embed, 8, "ascii");
  }
  const encoded = bytes.toString("base64");
  if (encoded.length !== 88) {
    throw new Error("synthetic issuer key must be 88 characters");
  }
  return encoded;
}

function keyWithVinShapedText(): string {
  const encoded = issuerKey(0);
  if (!/[A-HJ-NPR-Z0-9]{17}/.test(encoded) || /[A-HJ-NPR-Z0-9]{17}/i.test(Buffer.alloc(64, 0).toString("latin1"))) {
    throw new Error("synthetic issuer key must carry VIN-shaped base64 text only");
  }
  return encoded;
}

function nonCanonicalIssuerKey(): string {
  const canonical = issuerKey(3);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const last = canonical[85] ?? "A";
  const index = alphabet.indexOf(last);
  const flipped = alphabet[(index + 1) % alphabet.length] ?? "B";
  const candidate = `${canonical.slice(0, 85)}${flipped}==`;
  if (Buffer.from(candidate, "base64").toString("base64") === candidate) {
    throw new Error("expected a non-canonical issuer key");
  }
  return candidate;
}

function telemetryConfig(iss: unknown, extra: Record<string, unknown> = {}) {
  return {
    response: {
      synced: true,
      config: {
        hostname: "telemetry.test",
        ca: completeCertificate(`MIIB${VIN_LIKE_IN_KEY}FAKECERT`),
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
  it("returns the allowed car config for a valid 88-char key and omits iss and ca", async () => {
    const iss = keyWithVinShapedText();
    const text = await callTelemetry(telemetryConfig(iss), ALLOWED_VIN, ALLOWED_VIN);
    expect(text).toContain("telemetry.test");
    expect(text).toContain("synced");
    expect(text).not.toContain(iss);
    expect(text).not.toContain("BEGIN CERTIFICATE");
    expect(text).not.toContain(VIN_LIKE_IN_KEY);
  });

  it("rejects an issuer key with the wrong length", async () => {
    const text = await callTelemetry(telemetryConfig(issuerKey(4).slice(0, 87)), ALLOWED_VIN, ALLOWED_VIN);
    expect(text).not.toContain("telemetry.test");
  });

  it("rejects an issuer key with non-canonical padding", async () => {
    const text = await callTelemetry(telemetryConfig(nonCanonicalIssuerKey()), ALLOWED_VIN, ALLOWED_VIN);
    expect(text).not.toContain("telemetry.test");
  });

  it("drops a dad VIN in plain text next to a valid issuer key", async () => {
    const text = await callTelemetry(
      telemetryConfig(issuerKey(5), { note: `owner-${BLOCKED_VIN}` }),
      ALLOWED_VIN,
      ALLOWED_VIN,
    );
    expect(text).not.toContain("telemetry.test");
    expect(text).not.toContain(BLOCKED_VIN);
  });

  it("refuses the dad car as the requested car", async () => {
    const { runtime, calls } = createTestRuntime(
      (call) => {
        if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
          return jsonResponse(telemetryConfig(issuerKey(6)));
        }
        return defaultFleetHandler(call);
      },
      { TESLA_ALLOWED_VINS: ALLOWED_VIN, TESLA_DEFAULT_VEHICLE: ALLOWED_VIN },
    );
    const text = await callTool(runtime, "fleet_telemetry_config_get", { vehicle: BLOCKED_VIN });
    expect(text).toContain("vehicle_not_allowed");
    expect(text).not.toContain("telemetry.test");
    expect(calls.some((call) => call.url.includes("/fleet_telemetry_config"))).toBe(false);
    expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
  });

  it("rejects a canonical key whose decoded bytes contain a dad VIN", async () => {
    const text = await callTelemetry(telemetryConfig(issuerKey(7, BLOCKED_VIN)), ALLOWED_VIN, ALLOWED_VIN);
    expect(text).not.toContain("telemetry.test");
    expect(text).not.toContain(BLOCKED_VIN);
  });
});

async function callTelemetry(payload: unknown, allowedVins: string, vehicle: string): Promise<string> {
  const { runtime, calls } = createTestRuntime(
    (call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse(payload);
      }
      return defaultFleetHandler(call);
    },
    { TESLA_ALLOWED_VINS: allowedVins, TESLA_DEFAULT_VEHICLE: ALLOWED_VIN },
  );
  const text = await callTool(runtime, "fleet_telemetry_config_get", { vehicle });
  expect(calls.some((call) => call.url.endsWith("/wake_up") || call.url.includes("/command/"))).toBe(false);
  return text;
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
