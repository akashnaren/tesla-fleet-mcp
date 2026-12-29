import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mqtt from "mqtt";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { longevityStoreFor } from "../src/longevity-store.js";
import { LONGEVITY_CONFIG_FIELDS } from "../src/longevity-signals.js";
import { createMcpServer } from "../src/mcp/server.js";
import { closeTelemetryMqtt, startTelemetryMqtt, telemetryMqttStatus } from "../src/telemetry-mqtt.js";
import { flushMqttTelemetry, ingestMqttTelemetry, pendingMqttFields } from "../src/telemetry-receiver.js";
import { stopStreamingWithoutWake, telemetryBudgetFor } from "../src/telemetry-budget.js";
import { closeHttp, startHttp } from "../src/transports/http.js";
import {
  decodePayload,
  encodeFleetTelemetryPayload,
  mqttMessagesFromPayload,
  type LongevityPayloadFields,
} from "./fleet-telemetry-v0102.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";
import { startTestMqttBroker } from "./mqtt-broker.js";

const VIN_A = "5YJ3E1EA1KF000001";
const VIN_B = "5YJ3E1EA1KF000002";
const DAYTIME = new Date("2026-07-15T18:00:00.000Z");
const HTTP_TOKEN = "http-secret-token";

function sampleFields(soc: number): LongevityPayloadFields {
  return {
    ModuleTempMin: 21.5,
    ModuleTempMax: 24.25,
    DiStatorTempF: 30,
    DiStatorTempR: 31,
    DiStatorTempREL: 32,
    DiStatorTempRER: 33,
    BrickVoltageMin: 3.7,
    BrickVoltageMax: 3.75,
    DetailedChargeState: "DetailedChargeStateDisconnected",
    ChargingCableType: "CableTypeIEC",
    FastChargerPresent: false,
    Soc: soc,
    Odometer: 12000.5,
    TpmsPressureFl: 2.9,
    TpmsPressureFr: 2.91,
    TpmsPressureRl: 2.92,
    TpmsPressureRr: 2.93,
    TpmsLastSeenPressureTimeFl: 1_784_000_000,
    TpmsLastSeenPressureTimeFr: 1_784_000_100,
    TpmsLastSeenPressureTimeRl: 1_784_000_200,
    TpmsLastSeenPressureTimeRr: 1_784_000_300,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for condition");
}

async function connect(runtime: ReturnType<typeof createTestRuntime>["runtime"]) {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ text: string }>;
    return { isError: result.isError === true, text: content[0]?.text ?? "" };
  };
  return { client, call };
}

async function publishMessages(url: string, messages: Array<{ topic: string; body: string }>): Promise<void> {
  const client = mqtt.connect(url, { protocolVersion: 4, reconnectPeriod: 0 });
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve());
    client.once("error", reject);
  });
  for (const message of messages) {
    await new Promise<void>((resolve, reject) => {
      client.publish(message.topic, message.body, { qos: 1 }, (error) => (error ? reject(error) : resolve()));
    });
  }
  await new Promise<void>((resolve) => client.end(false, {}, () => resolve()));
}

describe("longevity hold", () => {
  it("merges a real v0.10.2 protobuf Payload published as per-field MQTT JSON", async () => {
    const broker = await startTestMqttBroker();
    const dir = await mkdtemp(join(tmpdir(), "tfm-hold-mqtt-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: VIN_A,
      TESLA_TELEMETRY_MQTT_URL: broker.url,
    });
    runtime.now = () => DAYTIME;
    const handle = await startTelemetryMqtt(runtime);
    try {
      await waitFor(() => telemetryMqttStatus(runtime) === "connected");
      const first = encodeFleetTelemetryPayload({
        vin: VIN_A,
        createdAtSeconds: 1_784_000_000,
        fields: sampleFields(80),
      });
      const second = encodeFleetTelemetryPayload({
        vin: VIN_A,
        createdAtSeconds: 1_784_000_150,
        fields: sampleFields(78),
      });
      const decoded = decodePayload(first);
      expect(decoded.vin).toBe(VIN_A);
      expect(decoded.createdAtSeconds).toBe(1_784_000_000);
      expect(Object.keys(decoded.fields).sort()).toEqual([...LONGEVITY_CONFIG_FIELDS].sort());
      const firstMessages = mqttMessagesFromPayload(first);
      expect(firstMessages).toHaveLength(LONGEVITY_CONFIG_FIELDS.length);
      expect(firstMessages.every((message) => message.topic.startsWith(`telemetry/${VIN_A}/v/`))).toBe(true);
      expect(firstMessages.find((message) => message.topic.endsWith("/Soc"))?.body).toBe("80");
      expect(firstMessages.find((message) => message.topic.endsWith("/DetailedChargeState"))?.body).toBe(
        '"DetailedChargeStateDisconnected"',
      );
      expect(firstMessages.find((message) => message.topic.endsWith("/ChargingCableType"))?.body).toBe('"CableTypeIEC"');
      expect(firstMessages.some((message) => message.body.includes("CreatedAt") || message.body.includes("created_at"))).toBe(
        false,
      );
      await publishMessages(broker.url, firstMessages);
      await waitFor(() => pendingMqttFields(runtime, VIN_A).length === LONGEVITY_CONFIG_FIELDS.length);
      await flushMqttTelemetry(runtime);
      await publishMessages(broker.url, mqttMessagesFromPayload(second));
      await waitFor(() => pendingMqttFields(runtime, VIN_A).length === LONGEVITY_CONFIG_FIELDS.length);
      await flushMqttTelemetry(runtime);
      const summary = longevityStoreFor(runtime)?.summaryFor(VIN_A);
      expect(summary?.sample_count).toBe(2);
      expect(summary?.latest?.fields.Soc).toBe(78);
      expect(summary?.latest?.fields.BrickVoltageMin).toBeCloseTo(3.7);
      expect(summary?.latest?.fields.BrickVoltageMax).toBeCloseTo(3.75);
      expect(summary?.latest?.fields.TpmsPressureRr).toBeCloseTo(2.93);
      expect(summary?.latest?.fields.TpmsLastSeenPressureTimeFl).toBe(1_784_000_000);
      expect(summary?.brick_voltage_imbalance).toBeCloseTo(0.05);
      expect(summary?.phantom_drain_soc).toBe(2);
      expect(summary?.tpms_read_at).toBe(new Date(1_784_000_000 * 1000).toISOString());
      expect(summary?.latest?.ts_source).toBe("receive");
      expect(summary?.latest?.recorded_at).toBe(DAYTIME.toISOString());
      for (const field of LONGEVITY_CONFIG_FIELDS) {
        expect(summary?.latest?.fields[field]).not.toBeUndefined();
      }
    } finally {
      if (handle) {
        await closeTelemetryMqtt(handle);
      }
      await broker.close();
    }
  });

  it("keeps MCP up with 141 tools when the broker is down at startup", async () => {
    const reserved = await startTestMqttBroker();
    const port = reserved.port;
    await reserved.close();
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: VIN_A,
      TESLA_TELEMETRY_MQTT_URL: `mqtt://127.0.0.1:${port}`,
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
    });
    runtime.config.port = 0;
    runtime.config.mcpAuthToken = HTTP_TOKEN;
    const handle = await startTelemetryMqtt(runtime);
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      await waitFor(() => telemetryMqttStatus(runtime) === "broker_unavailable");
      const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true, telemetry_mqtt: "broker_unavailable" });
      const listed = await listTools(address.port);
      expect(listed).toHaveLength(141);
      const { call } = await connect(runtime);
      const status = await call("tesla_status");
      expect(status.isError).toBe(false);
      expect(status.text).toContain("broker_unavailable");
    } finally {
      if (handle) {
        await closeTelemetryMqtt(handle);
      }
      await closeHttp(server);
    }
  });

  it("keeps MCP up and reports auth_failed for a bad MQTT password", async () => {
    const broker = await startTestMqttBroker({ username: "telemetry", password: "correct-password" });
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: VIN_A,
      TESLA_TELEMETRY_MQTT_URL: broker.url,
      TESLA_TELEMETRY_MQTT_USERNAME: "telemetry",
      TESLA_TELEMETRY_MQTT_PASSWORD: "wrong-password",
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: HTTP_TOKEN,
    });
    runtime.config.port = 0;
    runtime.config.mcpAuthToken = HTTP_TOKEN;
    const handle = await startTelemetryMqtt(runtime);
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      await waitFor(() => telemetryMqttStatus(runtime) === "auth_failed");
      const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      expect(await health.json()).toMatchObject({ ok: true, telemetry_mqtt: "auth_failed" });
      expect(await listTools(address.port)).toHaveLength(141);
      const { call } = await connect(runtime);
      expect((await call("tesla_status")).text).toContain("auth_failed");
    } finally {
      if (handle) {
        await closeTelemetryMqtt(handle);
      }
      await closeHttp(server);
      await broker.close();
    }
  });

  it("reconnects after the broker drops mid-run", async () => {
    const broker = await startTestMqttBroker();
    const dir = await mkdtemp(join(tmpdir(), "tfm-hold-reconnect-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: VIN_A,
      TESLA_TELEMETRY_MQTT_URL: broker.url,
    });
    runtime.now = () => DAYTIME;
    const handle = await startTelemetryMqtt(runtime);
    try {
      await waitFor(() => telemetryMqttStatus(runtime) === "connected");
      broker.dropClients();
      await waitFor(() => telemetryMqttStatus(runtime) === "broker_unavailable");
      await waitFor(() => telemetryMqttStatus(runtime) === "connected");
      await publishMessages(broker.url, [{ topic: `telemetry/${VIN_A}/v/Soc`, body: "66" }]);
      await waitFor(() => pendingMqttFields(runtime, VIN_A).includes("Soc"));
      await flushMqttTelemetry(runtime);
      expect(longevityStoreFor(runtime)?.summaryFor(VIN_A).latest?.fields.Soc).toBe(66);
    } finally {
      if (handle) {
        await closeTelemetryMqtt(handle);
      }
      await broker.close();
    }
  });

  it("refuses longevity start and makes zero Tesla config calls when the allowlist is empty", async () => {
    const broker = await startTestMqttBroker();
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
      TESLA_TELEMETRY_MQTT_URL: broker.url,
    });
    const handle = await startTelemetryMqtt(runtime);
    try {
      expect(handle).toBeUndefined();
      expect(telemetryMqttStatus(runtime)).toBe("allowlist_required");
      expect(await stopStreamingWithoutWake(runtime)).toEqual([]);
      const { call } = await connect(runtime);
      const created = await call("fleet_telemetry_config_create", {
        vins: [VIN_A],
        confirm: true,
        config: { ca: "pem", hostname: "telemetry.test", port: 443, fields: {} },
      });
      expect(created.isError).toBe(true);
      expect(created.text).toContain("allowed_vins_required");
      const deleted = await call("fleet_telemetry_config_delete", { vehicle: VIN_A, confirm: true });
      expect(deleted.isError).toBe(true);
      expect(calls.some((item) => item.url.includes("fleet_telemetry_config"))).toBe(false);
      expect(calls.some((item) => item.url.includes("/api/1/vehicles") && item.method === "GET" && !item.url.includes("/api/1/vehicles/"))).toBe(
        false,
      );
    } finally {
      await broker.close();
    }
  });

  it("stops only allowlisted VIN A and never deletes VIN B", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({
          response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } },
        });
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: VIN_A,
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    runtime.now = () => DAYTIME;
    telemetryBudgetFor(runtime).recordObserved(1);
    const stopped = await stopStreamingWithoutWake(runtime);
    expect(stopped).toEqual([VIN_A]);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes(`${VIN_A}/fleet_telemetry_config`))).toBe(true);
    expect(calls.some((item) => item.url.includes(VIN_B))).toBe(false);
    const getsAfterStop = calls.filter((item) => item.method === "GET" && item.url.includes("fleet_telemetry_config")).length;
    await stopStreamingWithoutWake(runtime);
    expect(calls.filter((item) => item.method === "GET" && item.url.includes("fleet_telemetry_config"))).toHaveLength(getsAfterStop);
  });

  it("rejects a non-integer receive hour", () => {
    expect(() => loadConfig(testEnv({ TESLA_TELEMETRY_RECEIVE_START_HOUR: "7.5" }))).toThrow(/whole hours/);
  });

  it("keeps two back-to-back payloads for the same VIN as two samples", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-hold-burst-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: VIN_A,
    });
    runtime.now = () => DAYTIME;
    const first = sampleFields(80);
    const second = sampleFields(78);
    for (const field of LONGEVITY_CONFIG_FIELDS) {
      await ingestMqttTelemetry(runtime, VIN_A, field, first[field]);
    }
    for (const field of LONGEVITY_CONFIG_FIELDS) {
      await ingestMqttTelemetry(runtime, VIN_A, field, second[field]);
    }
    await flushMqttTelemetry(runtime);
    const samples = longevityStoreFor(runtime)?.samplesFor(VIN_A) ?? [];
    expect(samples).toHaveLength(2);
    expect(samples[0]?.fields.Soc).toBe(80);
    expect(samples[1]?.fields.Soc).toBe(78);
    expect(samples[0]?.ts_source).toBe("receive");
    expect(samples[1]?.ts_source).toBe("receive");
    expect(samples[0]?.recorded_at).toBe(DAYTIME.toISOString());
    expect(longevityStoreFor(runtime)?.summaryFor(VIN_A).phantom_drain_soc).toBe(2);
  });

  it("never mixes interleaved VIN field messages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-hold-interleave-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: `${VIN_A},${VIN_B}`,
    });
    runtime.now = () => DAYTIME;
    await ingestMqttTelemetry(runtime, VIN_A, "Soc", 80);
    await ingestMqttTelemetry(runtime, VIN_B, "Soc", 40);
    await ingestMqttTelemetry(runtime, VIN_A, "BrickVoltageMin", 3.7);
    await ingestMqttTelemetry(runtime, VIN_B, "BrickVoltageMax", 3.9);
    await ingestMqttTelemetry(runtime, VIN_A, "BrickVoltageMax", 3.75);
    await ingestMqttTelemetry(runtime, VIN_B, "BrickVoltageMin", 3.6);
    await flushMqttTelemetry(runtime);
    const sampleA = longevityStoreFor(runtime)?.samplesFor(VIN_A)[0];
    const sampleB = longevityStoreFor(runtime)?.samplesFor(VIN_B)[0];
    expect(longevityStoreFor(runtime)?.samplesFor(VIN_A)).toHaveLength(1);
    expect(longevityStoreFor(runtime)?.samplesFor(VIN_B)).toHaveLength(1);
    expect(sampleA?.fields).toEqual({ Soc: 80, BrickVoltageMin: 3.7, BrickVoltageMax: 3.75 });
    expect(sampleB?.fields).toEqual({ Soc: 40, BrickVoltageMax: 3.9, BrickVoltageMin: 3.6 });
    expect(sampleA?.ts_source).toBe("receive");
    expect(sampleB?.ts_source).toBe("receive");
  });

  it("starts a new sample when the gap since the last VIN message exceeds 1s", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-hold-gap-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: VIN_A,
    });
    let now = DAYTIME;
    runtime.now = () => now;
    await ingestMqttTelemetry(runtime, VIN_A, "Soc", 80);
    now = new Date(DAYTIME.getTime() + 1_001);
    await ingestMqttTelemetry(runtime, VIN_A, "BrickVoltageMin", 3.7);
    await flushMqttTelemetry(runtime);
    const samples = longevityStoreFor(runtime)?.samplesFor(VIN_A) ?? [];
    expect(samples).toHaveLength(2);
    expect(samples[0]?.fields).toEqual({ Soc: 80 });
    expect(samples[1]?.fields).toEqual({ BrickVoltageMin: 3.7 });
    expect(samples[0]?.recorded_at).toBe(DAYTIME.toISOString());
    expect(samples[1]?.recorded_at).toBe(now.toISOString());
  });
});

async function listTools(port: number): Promise<unknown[]> {
  const initialize = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${HTTP_TOKEN}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  });
  const sessionId = initialize.headers.get("mcp-session-id") ?? "";
  const listed = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${HTTP_TOKEN}`,
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  const body = JSON.parse(await listed.text()) as { result?: { tools?: unknown[] } };
  return body.result?.tools ?? [];
}
