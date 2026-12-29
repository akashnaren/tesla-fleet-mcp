import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { LongevityStore } from "../src/longevity-store.js";
import { LONGEVITY_CONFIG_FIELDS, parseLongevityPayload, summarizeLongevity } from "../src/longevity-signals.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  DEFAULT_SIGNAL_BUDGET,
  planLongevityCost,
  telemetryBudgetFor,
  waitForTelemetryStopRound,
  worstCaseSignals,
} from "../src/telemetry-budget.js";
import { fetchCachedVehicleData, fetchOnDemandVehicleData } from "../src/live-reads.js";
import { runOdometerCli } from "../src/odometer-cli.js";
import { handleTelemetryPush, ingestMqttTelemetry, ingestTelemetryPayload } from "../src/telemetry-receiver.js";
import { parseMqttMetric } from "../src/telemetry-mqtt.js";
import { startTelemetryMtls } from "../src/telemetry-mtls.js";
import { isTelemetryReceiveWindow, validateReceiveSchedule } from "../src/telemetry-schedule.js";
import { startHttp } from "../src/transports/http.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse, testEnv } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const BLOCKED = "5YJ3E1EA1KF000002";
const DAYTIME = new Date("2026-07-15T18:00:00.000Z");
const NIGHT = new Date("2026-07-16T08:00:00.000Z");

function openReceiveWindow(runtime: { now: () => Date }): void {
  runtime.now = () => DAYTIME;
}

function closeReceiveWindow(runtime: { now: () => Date }): void {
  runtime.now = () => NIGHT;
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

function longevityFields(interval: number): Record<string, { interval_seconds: number }> {
  return Object.fromEntries(LONGEVITY_CONFIG_FIELDS.map((name) => [name, { interval_seconds: interval }]));
}

describe("longevity telemetry", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays off by default and does not require new env vars", () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    expect(runtime.config.longevityEnabled).toBe(false);
    expect(runtime.config.telemetryMtlsEnabled).toBe(false);
    expect(runtime.config.telemetrySignalBudget).toBe(DEFAULT_SIGNAL_BUDGET);
    expect(runtime.config.telemetryReceiveStartHour).toBe(7);
    expect(runtime.config.telemetryReceiveEndHour).toBe(20);
  });

  it("uses a DST-aware 7 AM to 8 PM Pacific receive window", () => {
    const schedule = { startHour: 7, endHour: 20, timeZone: "America/Los_Angeles" };
    expect(isTelemetryReceiveWindow(new Date("2026-01-15T15:00:00.000Z"), schedule)).toBe(true);
    expect(isTelemetryReceiveWindow(new Date("2026-01-15T14:59:00.000Z"), schedule)).toBe(false);
    expect(isTelemetryReceiveWindow(new Date("2026-07-15T14:00:00.000Z"), schedule)).toBe(true);
    expect(isTelemetryReceiveWindow(new Date("2026-07-15T13:59:00.000Z"), schedule)).toBe(false);
    expect(isTelemetryReceiveWindow(new Date("2026-07-16T03:00:00.000Z"), schedule)).toBe(false);
  });

  it("refuses wrapped, equal, 24-hour, and non-Pacific receive schedules at startup", () => {
    expect(() => validateReceiveSchedule({ startHour: 20, endHour: 7, timeZone: "America/Los_Angeles" })).toThrow(
      /telemetry_schedule_invalid|wrap/,
    );
    expect(() => validateReceiveSchedule({ startHour: 7, endHour: 7, timeZone: "America/Los_Angeles" })).toThrow();
    expect(() => validateReceiveSchedule({ startHour: 0, endHour: 24, timeZone: "America/Los_Angeles" })).toThrow();
    expect(() => validateReceiveSchedule({ startHour: 7, endHour: 20, timeZone: "UTC" })).toThrow();
    expect(() => validateReceiveSchedule({ startHour: 7, endHour: 20, timeZone: "Not/A_Zone" })).toThrow();
    expect(() => loadConfig(testEnv({ TESLA_TELEMETRY_RECEIVE_START_HOUR: "0", TESLA_TELEMETRY_RECEIVE_END_HOUR: "24" }))).toThrow();
    expect(() => loadConfig(testEnv({ TESLA_TELEMETRY_RECEIVE_TZ: "UTC" }))).toThrow();
  });

  it("lengthens a 60 second interval when the 24 hour worst case would reach the cap", () => {
    const schedule = { startHour: 7, endHour: 20, timeZone: "America/Los_Angeles" };
    const one = planLongevityCost(1, LONGEVITY_CONFIG_FIELDS.length, DEFAULT_SIGNAL_BUDGET, schedule);
    const two = planLongevityCost(2, LONGEVITY_CONFIG_FIELDS.length, DEFAULT_SIGNAL_BUDGET, schedule);
    const three = planLongevityCost(3, LONGEVITY_CONFIG_FIELDS.length, DEFAULT_SIGNAL_BUDGET, schedule);
    expect(one.window_hours).toBe(24);
    expect(one.interval_lengthened).toBe(true);
    expect(LONGEVITY_CONFIG_FIELDS).toContain("TpmsLastSeenPressureTimeFl");
    expect(LONGEVITY_CONFIG_FIELDS).toContain("TpmsLastSeenPressureTimeFr");
    expect(LONGEVITY_CONFIG_FIELDS).toContain("TpmsLastSeenPressureTimeRl");
    expect(LONGEVITY_CONFIG_FIELDS).toContain("TpmsLastSeenPressureTimeRr");
    expect(LONGEVITY_CONFIG_FIELDS).toHaveLength(21);
    expect(one.interval_seconds).toBe(150);
    expect(one.worst_case_signals).toBeLessThan(DEFAULT_SIGNAL_BUDGET);
    expect(two.interval_seconds).toBe(301);
    expect(three.interval_seconds).toBe(451);
    expect(three.worst_case_usd).toBeLessThan(2.5);
  });

  it("derives brick imbalance and parked phantom drain from SoC", () => {
    const first = parseLongevityPayload(
      {
        vin: VIN,
        data: {
          BrickVoltageMin: 3.9,
          BrickVoltageMax: 3.95,
          Soc: 80,
          Odometer: 1000,
          DetailedChargeState: "DetailedChargeStateDisconnected",
        },
      },
      VIN,
      new Date("2026-12-01T16:00:00.000Z"),
    );
    const second = parseLongevityPayload(
      {
        vin: VIN,
        data: {
          BrickVoltageMin: 3.89,
          BrickVoltageMax: 3.96,
          Soc: 78,
          Odometer: 1000,
          DetailedChargeState: "DetailedChargeStateDisconnected",
        },
      },
      VIN,
      new Date("2026-12-01T20:00:00.000Z"),
    );
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    const summary = summarizeLongevity(VIN, [first!, second!]);
    expect(summary.brick_voltage_imbalance).toBeCloseTo(0.07);
    expect(summary.phantom_drain_soc).toBe(2);
    expect(summary.limits.per_cell_voltage).toBe(false);
  });

  it("stores Tesla TPMS last-seen times and uses the oldest as the tyre read time", () => {
    const sample = parseLongevityPayload(
      {
        vin: VIN,
        data: {
          TpmsPressureFl: 2.9,
          TpmsLastSeenPressureTimeFl: 1_700_000_100,
          TpmsLastSeenPressureTimeFr: { seconds: 1_700_000_050, nanos: 0 },
          TpmsLastSeenPressureTimeRl: "2023-11-14T22:14:20.000Z",
          TpmsLastSeenPressureTimeRr: "1700000200",
        },
      },
      VIN,
      new Date("2026-12-01T16:00:00.000Z"),
    );
    expect(sample?.fields.TpmsLastSeenPressureTimeFl).toBe(1_700_000_100);
    expect(sample?.fields.TpmsLastSeenPressureTimeFr).toBe(1_700_000_050);
    expect(sample?.recorded_at).toBe("2026-12-01T16:00:00.000Z");
    const summary = summarizeLongevity(VIN, [sample!]);
    expect(summary.tpms_read_at).toBe(new Date(1_700_000_050 * 1000).toISOString());
  });

  it("drops invalid datums and unknown fields", () => {
    const sample = parseLongevityPayload(
      { data: { Soc: { invalid: true }, Location: { latitude: 1 }, ModuleTempMax: 31 } },
      VIN,
      new Date(),
    );
    expect(sample?.fields).toEqual({ ModuleTempMax: 31 });
  });

  it("refuses a telemetry config whose worst-case signals exceed the remaining budget", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
      TESLA_TELEMETRY_SIGNAL_BUDGET: "10",
    });
    const { call } = await connect(runtime);
    const result = await call("fleet_telemetry_config_create", {
      vins: [VIN],
      confirm: true,
      config: {
        ca: "pem",
        hostname: "telemetry.test",
        port: 443,
        fields: { Soc: { interval_seconds: 1 } },
      },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("telemetry_budget_exceeded");
    expect(calls.some((item) => item.url.includes("fleet_telemetry_config") && item.method === "POST")).toBe(false);
  });

  it("still accepts the existing empty-field telemetry config body", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const { call } = await connect(runtime);
    const config = { ca: "pem", hostname: "telemetry.test", port: 443, fields: {} };
    const result = await call("fleet_telemetry_config_create", { vins: [VIN], config, confirm: true });
    expect(result.isError).toBe(false);
    expect(calls.some((item) => item.method === "POST" && item.url.includes("/fleet_telemetry_config"))).toBe(true);
  });

  it("raises longevity intervals and refuses a field outside the minimal set", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: `${VIN},${BLOCKED}`,
    });
    const { call } = await connect(runtime);
    const refused = await call("fleet_telemetry_config_create", {
      vins: [VIN],
      confirm: true,
      config: {
        ca: "pem",
        hostname: "telemetry.test",
        port: 443,
        fields: { Location: { interval_seconds: 60 } },
      },
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("telemetry_fields_not_allowed");
    const accepted = await call("fleet_telemetry_config_create", {
      vins: [VIN],
      confirm: true,
      config: {
        ca: "pem",
        hostname: "telemetry.test",
        port: 443,
        fields: longevityFields(60),
      },
    });
    expect(accepted.isError).toBe(false);
    const sent = calls.find((item) => item.method === "POST" && item.url.includes("/fleet_telemetry_config"));
    const body = JSON.parse(sent?.body ?? "{}") as { config: { fields: Record<string, { interval_seconds: number }> } };
    expect(body.config.fields.Soc?.interval_seconds).toBe(301);
  });

  it("refuses delivery_policy and refuses a partial rewrite after the allowlist grows", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler, {
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
      TESLA_LONGEVITY: "1",
      TESLA_ALLOWED_VINS: VIN,
    });
    const { call } = await connect(runtime);
    const policy = await call("fleet_telemetry_config_create", {
      vins: [VIN],
      confirm: true,
      config: {
        ca: "pem",
        hostname: "telemetry.test",
        port: 443,
        delivery_policy: "latest",
        fields: { Soc: { interval_seconds: 60 } },
      },
    });
    expect(policy.isError).toBe(true);
    expect(policy.text).toContain("telemetry_fields_not_allowed");
    const first = await call("fleet_telemetry_config_create", {
      vins: [VIN],
      confirm: true,
      config: { ca: "pem", hostname: "telemetry.test", port: 443, fields: { Soc: { interval_seconds: 60 } } },
    });
    expect(first.isError).toBe(false);
    runtime.config.allowedVins = [VIN, BLOCKED];
    const partial = await call("fleet_telemetry_config_create", {
      vins: [BLOCKED],
      confirm: true,
      config: { ca: "pem", hostname: "telemetry.test", port: 443, fields: { Soc: { interval_seconds: 60 } } },
    });
    expect(partial.isError).toBe(true);
    expect(partial.text).toContain("telemetry_fleet_grew");
    const rewrite = await call("fleet_telemetry_config_create", {
      vins: [VIN, BLOCKED],
      confirm: true,
      config: { ca: "pem", hostname: "telemetry.test", port: 443, fields: { Soc: { interval_seconds: 60 } } },
    });
    expect(rewrite.isError).toBe(false);
    const sent = calls.filter((item) => item.method === "POST" && item.url.includes("/fleet_telemetry_config"));
    const body = JSON.parse(sent.at(-1)?.body ?? "{}") as {
      vins: string[];
      config: { fields: { Soc: { interval_seconds: number } } };
    };
    expect(body.vins).toEqual([VIN, BLOCKED]);
    expect(body.config.fields.Soc.interval_seconds).toBe(60);
  });

  it("counts worst-case signals from interval, include_fields, and horizon", () => {
    const now = new Date("2026-12-01T00:00:00.000Z");
    const signals = worstCaseSignals(
      [VIN],
      {
        exp: Math.floor(now.getTime() / 1000) + 60,
        fields: { Soc: { interval_seconds: 60, include_fields: ["BatteryLevel"] } },
      },
      now,
    );
    expect(signals).toBe(4);
  });

  it("ingests allowed longevity samples and hides a blocked VIN", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-longevity-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      MCP_TRANSPORT: "http",
      MCP_AUTH_TOKEN: "http-secret-token-16",
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_ALLOWED_VINS: VIN,
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
    });
    openReceiveWindow(runtime);
    runtime.config.port = 0;
    const server = await startHttp(runtime);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server failed to bind");
    }
    try {
      const denied = await fetch(`http://127.0.0.1:${address.port}/telemetry`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer telemetry-secret-token",
        },
        body: JSON.stringify({ vin: BLOCKED, data: { Soc: 50, ModuleTempMax: 20 } }),
      });
      expect(denied.status).toBe(403);
      const accepted = await fetch(`http://127.0.0.1:${address.port}/telemetry`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer telemetry-secret-token",
        },
        body: JSON.stringify({ vin: VIN, data: { Soc: 70, ModuleTempMax: 28, BrickVoltageMin: 3.9, BrickVoltageMax: 3.92 } }),
      });
      expect(accepted.status).toBe(202);
      const { client } = await connect(runtime);
      const resource = await client.readResource({ uri: "tesla://vehicles/longevity" });
      const text = resource.contents[0] && "text" in resource.contents[0] ? resource.contents[0].text : "";
      expect(text).toContain(VIN);
      expect(text).not.toContain(BLOCKED);
      expect(text).toContain("ModuleTempMax");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("returns 503 and drops longevity samples outside the receive window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-longevity-closed-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
    });
    closeReceiveWindow(runtime);
    let status = 0;
    const req = {
      method: "POST",
      headers: { authorization: "Bearer telemetry-secret-token" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ vin: VIN, data: { Soc: 70, ModuleTempMax: 22 } }));
      },
    } as unknown as IncomingMessage;
    const res = {
      writeHead(code: number) {
        status = code;
        return res;
      },
      end() {
        return res;
      },
    } as unknown as ServerResponse;
    await handleTelemetryPush(runtime, req, res);
    expect(status).toBe(503);
    const { client } = await connect(runtime);
    const resource = await client.readResource({ uri: "tesla://vehicles/longevity" });
    const text = resource.contents[0] && "text" in resource.contents[0] ? resource.contents[0].text : "";
    expect(text).not.toContain("ModuleTempMax");
  });

  it("accepts the old bearer receiver at night when longevity is off", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
    });
    closeReceiveWindow(runtime);
    let status = 0;
    const req = {
      method: "POST",
      headers: { authorization: "Bearer telemetry-secret-token" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ vin: VIN, data: { Soc: 70 } }));
      },
    } as unknown as IncomingMessage;
    const res = {
      writeHead(code: number) {
        status = code;
        return res;
      },
      end() {
        return res;
      },
    } as unknown as ServerResponse;
    await handleTelemetryPush(runtime, req, res);
    expect(runtime.config.longevityEnabled).toBe(false);
    expect(status).toBe(202);
  });

  it("binds telemetry systemd units to the rest-timer daytime target", () => {
    const receiver = readFileSync(new URL("../deploy/systemd/fleet-telemetry-receiver.service", import.meta.url), "utf8");
    const stack = readFileSync(new URL("../deploy/systemd/fleet-telemetry-stack.service", import.meta.url), "utf8");
    const startTimer = readFileSync(new URL("../deploy/systemd/fleet-telemetry-receiver-start.timer", import.meta.url), "utf8");
    const stopTimer = readFileSync(new URL("../deploy/systemd/fleet-telemetry-receiver-stop.timer", import.meta.url), "utf8");
    for (const unit of [receiver, stack]) {
      expect(unit).toContain("WantedBy=<daytime-rest-target>");
      expect(unit).toContain("PartOf=<daytime-rest-target>");
      expect(unit).toContain("Requires=<daytime-rest-target>");
      expect(unit).not.toMatch(/OnCalendar=/);
    }
    expect(startTimer).toContain("OnCalendar=<morning-rest-oncalendar>");
    expect(stopTimer).toContain("OnCalendar=<evening-rest-oncalendar>");
    expect(startTimer).not.toMatch(/OnCalendar=.*07:00/);
    expect(stopTimer).not.toMatch(/OnCalendar=.*20:00/);
  });

  it("keeps the stored reset odometer on snapshots after telemetry ingest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-longevity-odo-"));
    const liveAt = Date.now() - 60_000;
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data")) {
        return jsonResponse({
          response: {
            charge_state: { battery_level: 70, timestamp: liveAt },
            vehicle_state: { odometer: 11111.1, locked: true, timestamp: liveAt },
          },
        });
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_CALL_LOG_FILE: join(dir, "call-friction.sqlite"),
      TESLA_SNAPSHOT_FILE: join(dir, "snapshots.json"),
      TESLA_DEFAULT_VEHICLE: VIN,
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
    });
    openReceiveWindow(runtime);
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(runtime, vehicle);
    await fetchCachedVehicleData(runtime, vehicle);
    await runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"]);
    expect(runtime.snapshots.serve(VIN, runtime.config)?.odometer_miles).toBe(1200);

    const res = {
      writeHead() {
        return res;
      },
      end() {
        return res;
      },
    } as unknown as ServerResponse;
    await ingestTelemetryPayload(
      runtime,
      {
        vin: VIN,
        data: {
          vehicle_state: { odometer: 11111.1, timestamp: Date.now() },
          Odometer: 11111.1,
          Soc: 70,
        },
      },
      res,
      { longevityOnlyWindow: false },
    );

    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200);
    const served = runtime.snapshots.serve(VIN, runtime.config);
    expect(served?.odometer_miles).toBe(1200);
    expect(served?.odometer_source).toBe("overridden");
    const vehicleState = served?.vehicle_state;
    expect(vehicleState && typeof vehicleState === "object" ? (vehicleState as { odometer?: unknown }).odometer : undefined).toBe(1200);
  });

  it("parses the fleet-telemetry MQTT field topic and JSON payload", async () => {
    const metric = parseMqttMetric(`telemetry/${VIN}/v/Soc`, "70");
    expect(metric).toEqual({ vin: VIN, field: "Soc", value: 70 });
    expect(parseMqttMetric(`telemetry/${VIN}/alerts/Example/current`, "{}")).toBeUndefined();
    const dir = await mkdtemp(join(tmpdir(), "tfm-longevity-mqtt-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: VIN,
    });
    openReceiveWindow(runtime);
    expect(await ingestMqttTelemetry(runtime, VIN, "Soc", 70)).toBe("accepted");
    expect(await ingestMqttTelemetry(runtime, BLOCKED, "Soc", 40)).toBe("blocked");
    const { client } = await connect(runtime);
    const resource = await client.readResource({ uri: "tesla://vehicles/longevity" });
    const text = resource.contents[0] && "text" in resource.contents[0] ? resource.contents[0].text : "";
    expect(text).toContain("Soc");
    expect(text).not.toContain(BLOCKED);
  });

  it("refuses the old JSON mTLS ingest listener", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, { TESLA_TELEMETRY_MTLS: "1" });
    await expect(startTelemetryMtls(runtime)).rejects.toThrow(/fleet-telemetry|MQTT/);
  });

  it("skips longevity writes when free space is below the floor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-longevity-disk-"));
    const store = new LongevityStore(
      join(dir, "longevity.sqlite"),
      () => new Date("2026-12-28T18:00:00.000Z"),
      () => ({ freeBytes: 100, totalBytes: 1_000_000 }),
    );
    store.record({ vin: VIN, recorded_at: "2026-12-28T18:00:00.000Z", fields: { Soc: 50 } });
    expect(store.samplesFor(VIN)).toEqual([]);
    store.close();
  });

  it("does not wake a car when the budget stop deletes telemetry config", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ response: { synced: true, config: { fields: { Soc: { interval_seconds: 60 } } } } });
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
      TESLA_ALLOWED_VINS: VIN,
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    const req = {
      method: "POST",
      headers: { authorization: "Bearer telemetry-secret-token" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ vin: VIN, data: { Soc: 70, ModuleTempMax: 22 } }));
      },
    } as unknown as IncomingMessage;
    const chunks: string[] = [];
    const res = {
      writeHead() {
        return res;
      },
      end(body?: string) {
        if (body) {
          chunks.push(body);
        }
      },
    } as unknown as ServerResponse;
    telemetryBudgetFor(runtime).recordCreate([VIN], { fields: { Soc: { interval_seconds: 60 } } }, 1);
    await handleTelemetryPush(runtime, req, res);
    await waitForTelemetryStopRound(runtime);
    expect(calls.some((item) => item.url.includes("/wake_up"))).toBe(false);
    expect(calls.some((item) => item.method === "GET" && item.url.includes("fleet_telemetry_config"))).toBe(true);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes("fleet_telemetry_config"))).toBe(true);
  });

  it("deletes an active telemetry config that this server did not create", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.method === "GET" && call.url.includes("/fleet_telemetry_config")) {
        return jsonResponse({ response: { synced: true, config: { hostname: "telemetry.test", fields: { Soc: { interval_seconds: 60 } } } } });
      }
      return defaultFleetHandler(call);
    }, {
      TESLA_TELEMETRY_RECEIVER: "1",
      TESLA_TELEMETRY_TOKEN: "telemetry-secret-token",
      TESLA_TELEMETRY_SIGNAL_BUDGET: "1",
      TESLA_TELEMETRY_BILLING_MARGIN_USD: "0",
      TESLA_ALLOWED_VINS: VIN,
    });
    runtime.config.telemetryBillingMarginUsd = 0;
    runtime.config.telemetrySignalBudget = 1;
    const req = {
      method: "POST",
      headers: { authorization: "Bearer telemetry-secret-token" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ vin: VIN, data: { Soc: 70 } }));
      },
    } as unknown as IncomingMessage;
    const res = {
      writeHead() {
        return res;
      },
      end() {
        return res;
      },
    } as unknown as ServerResponse;
    await handleTelemetryPush(runtime, req, res);
    await waitForTelemetryStopRound(runtime);
    expect(calls.some((item) => item.method === "DELETE" && item.url.includes(`${VIN}/fleet_telemetry_config`))).toBe(true);
    expect(calls.some((item) => item.url.includes("/wake_up"))).toBe(false);
  });

  it("stores telemetry budget VINs as HMACs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-budget-hmac-"));
    const budgetFile = join(dir, "telemetry-budget.json");
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_TELEMETRY_BUDGET_FILE: budgetFile,
    });
    telemetryBudgetFor(runtime).recordCreate([VIN], { fields: { Soc: { interval_seconds: 60 } } }, 1);
    const saved = readFileSync(budgetFile, "utf8");
    expect(saved).not.toContain(VIN);
    expect(saved).toMatch(/[0-9a-f]{64}/);
  });
});
