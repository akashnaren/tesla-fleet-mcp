import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { billedCallKind } from "../src/billed-calls.js";
import { runWithClient } from "../src/client-context.js";
import { COMMANDS } from "../src/mcp/commands.js";
import { createMcpServer } from "../src/mcp/server.js";
import { TOOL_METADATA } from "../src/mcp/tool-metadata.js";
import type { Runtime } from "../src/runtime.js";
import { TeslaHttp } from "../src/tesla/http.js";
import type { McpClientProfile } from "../src/types.js";
import { createTestRuntime as createBaseRuntime, defaultFleetHandler, jsonResponse, type MockCall } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const OTHER_VIN = "5YJ3E1EA1KF000002";
const INVITE_CODE = "invite-code-abc123";
const SHARE_LINK = `https://share.test/invite/${INVITE_CODE}`;
const PROXY = "https://proxy.test";

const RESTRICTED: McpClientProfile = {
  id: "family-phone",
  token: "family-token-value",
  defaultVehicle: VIN,
  readOnly: undefined,
  allowSensitiveCommands: undefined,
  allowedVehicles: [VIN],
  allowEnergy: undefined,
  blockedCommands: undefined,
};

function createTestRuntime(
  fleet: (call: MockCall) => Response | Promise<Response>,
  env: Record<string, string> = {},
) {
  return createBaseRuntime(fleet, { TESLA_DEFAULT_VEHICLE: VIN, ...env });
}

interface ToolOutcome {
  isError: boolean;
  text: string;
}

async function connect(runtime: Runtime, profile?: McpClientProfile) {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
    const run = () => client.callTool({ name, arguments: args });
    const result = await (profile ? runWithClient(profile, run) : run());
    const content = result.content as Array<{ text: string }>;
    return { isError: result.isError === true, text: content[0]?.text ?? "" };
  };
  return { client, call };
}

function handler(call: MockCall): Response {
  if (call.url.endsWith("/invitations") && call.method === "POST") {
    return jsonResponse({ response: { id: 429509621657, vin: VIN, code: INVITE_CODE, share_link: SHARE_LINK } }, 201);
  }
  if (call.url.endsWith("/invitations/redeem")) {
    return jsonResponse({ response: { vehicle_id_s: "101", vin: VIN } });
  }
  if (call.url.includes("/fleet_telemetry_error_vins")) {
    return jsonResponse({ response: { fleet_telemetry_error_vins: [VIN, OTHER_VIN] } });
  }
  return defaultFleetHandler(call);
}

function upstream(calls: MockCall[]): MockCall[] {
  return calls.filter(
    (call) => !call.url.startsWith("https://auth.test") && !/\/api\/1\/vehicles(\?|$)/.test(call.url),
  );
}

const WRITE_TOOLS: Array<{ name: string; args: Record<string, unknown>; method: string; url: string; body?: unknown }> = [
  {
    name: "speed_limit_clear_pin_admin",
    args: {},
    method: "POST",
    url: `/api/1/vehicles/${VIN}/command/speed_limit_clear_pin_admin`,
    body: {},
  },
  {
    name: "parental_controls_activate",
    args: { pin: "1234" },
    method: "POST",
    url: `/api/1/vehicles/${VIN}/command/parental_controls_activate`,
    body: { pin: "1234" },
  },
  {
    name: "parental_controls_deactivate",
    args: { pin: "1234" },
    method: "POST",
    url: `/api/1/vehicles/${VIN}/command/parental_controls_deactivate`,
    body: { pin: "1234" },
  },
  {
    name: "parental_controls_enable_setting",
    args: { setting: "Curfew", enable: true },
    method: "POST",
    url: `/api/1/vehicles/${VIN}/command/parental_controls_enable_setting`,
    body: { setting: "Curfew", enable: true },
  },
  {
    name: "parental_controls_set_speed_limit",
    args: { limit_mph: 65 },
    method: "POST",
    url: `/api/1/vehicles/${VIN}/command/parental_controls_set_speed_limit`,
    body: { limit_mph: 65 },
  },
  {
    name: "parental_controls_clear_pin_admin",
    args: {},
    method: "POST",
    url: `/api/1/vehicles/${VIN}/command/parental_controls_clear_pin_admin`,
    body: {},
  },
  {
    name: "drivers_remove",
    args: { share_user_id: "800001" },
    method: "DELETE",
    url: `/api/1/vehicles/${VIN}/drivers?share_user_id=800001`,
  },
  {
    name: "share_invite_create",
    args: {},
    method: "POST",
    url: `/api/1/vehicles/${VIN}/invitations`,
    body: {},
  },
  {
    name: "share_invite_redeem",
    args: { code: INVITE_CODE },
    method: "POST",
    url: "/api/1/invitations/redeem",
    body: { code: INVITE_CODE },
  },
  {
    name: "share_invite_revoke",
    args: { id: "429509621657" },
    method: "POST",
    url: `/api/1/vehicles/${VIN}/invitations/429509621657/revoke`,
    body: {},
  },
  {
    name: "fleet_telemetry_config_create",
    args: { vins: [VIN], config: { ca: "pem", hostname: "telemetry.test", port: 443, fields: {} } },
    method: "POST",
    url: "/api/1/vehicles/fleet_telemetry_config",
    body: { vins: [VIN], config: { ca: "pem", hostname: "telemetry.test", port: 443, fields: {} } },
  },
  {
    name: "fleet_telemetry_config_delete",
    args: {},
    method: "DELETE",
    url: `/api/1/vehicles/${VIN}/fleet_telemetry_config`,
  },
];

describe("v1.3 sensitive write tools", () => {
  it.each(WRITE_TOOLS)("$name is gated by sensitive, read-only, confirm, and the denylist", async (tool) => {
    expect(TOOL_METADATA[tool.name as keyof typeof TOOL_METADATA].tier).toBe("sensitive");
    const gates: Array<{ env: Record<string, string>; confirm: boolean; error: string }> = [
      { env: {}, confirm: true, error: "sensitive_blocked" },
      { env: { TESLA_ALLOW_SENSITIVE_COMMANDS: "1", TESLA_READ_ONLY: "1" }, confirm: true, error: "read_only" },
      { env: { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" }, confirm: false, error: "confirm_required" },
      {
        env: { TESLA_ALLOW_SENSITIVE_COMMANDS: "1", TESLA_BLOCKED_COMMANDS: tool.name },
        confirm: true,
        error: "command_blocked",
      },
    ];
    for (const gate of gates) {
      const { runtime, calls } = createTestRuntime(handler, gate.env);
      const { call } = await connect(runtime);
      const result = await call(tool.name, { ...tool.args, confirm: gate.confirm });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(gate.error);
      expect(upstream(calls)).toEqual([]);
    }
  });

  it.each(WRITE_TOOLS)("$name sends the documented request", async (tool) => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const { call } = await connect(runtime);
    const result = await call(tool.name, { ...tool.args, confirm: true });
    expect(result.isError).toBe(false);
    const sent = upstream(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe(tool.method);
    expect(sent[0]?.url).toBe(`https://fleet.test${tool.url}`);
    expect(sent[0]?.body ? JSON.parse(sent[0].body) : undefined).toEqual(tool.body);
  });

  const VEHICLE_SCOPED = WRITE_TOOLS.filter(
    (tool) => !["share_invite_redeem", "fleet_telemetry_config_create"].includes(tool.name),
  );

  it.each(VEHICLE_SCOPED)("$name refuses a vehicle outside the client allowlist", async (tool) => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const { call } = await connect(runtime, RESTRICTED);
    const result = await call(tool.name, { ...tool.args, vehicle: OTHER_VIN, confirm: true });
    expect(result.isError).toBe(true);
    expect(upstream(calls)).toEqual([]);
  });

  it("refuses redeem for any vehicle-allowlisted client before contacting Tesla", async () => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const { call } = await connect(runtime, RESTRICTED);
    const result = await call("share_invite_redeem", { code: INVITE_CODE, confirm: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("vehicle_not_allowed");
    expect(result.text).not.toContain(INVITE_CODE);
    expect(upstream(calls)).toEqual([]);
  });

  it("requires every telemetry VIN to be allowed before sending anything", async () => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const { call } = await connect(runtime, RESTRICTED);
    const config = { ca: "pem", hostname: "telemetry.test", port: 443, fields: {} };
    const result = await call("fleet_telemetry_config_create", { vins: [VIN, OTHER_VIN], config, confirm: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("vehicle_not_allowed");
    expect(upstream(calls)).toEqual([]);
  });

  it("signs telemetry config through the proxy and keeps extra config keys", async () => {
    const { runtime, calls } = createTestRuntime(handler, {
      TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
      TESLA_PROXY_URL: PROXY,
    });
    const { call } = await connect(runtime);
    const config = {
      ca: "pem",
      hostname: "telemetry.test",
      port: 443,
      fields: { Soc: { interval_seconds: 60, minimum_delta: 1 } },
      alert_types: ["service"],
    };
    const result = await call("fleet_telemetry_config_create", { vins: [VIN], config, confirm: true });
    expect(result.isError).toBe(false);
    const sent = upstream(calls);
    expect(sent[0]?.url).toBe(`${PROXY}/api/1/vehicles/fleet_telemetry_config`);
    expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({ vins: [VIN], config });
  });

  it("keeps invite codes and links out of the audit log and redeem errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-invite-"));
    const auditFile = join(dir, "audit.jsonl");
    const { runtime } = createTestRuntime(
      (call) =>
        call.url.endsWith("/invitations/redeem")
          ? jsonResponse({ error: `bad code ${JSON.parse(call.body).code}` }, 400)
          : handler(call),
      { TESLA_ALLOW_SENSITIVE_COMMANDS: "1", TESLA_AUDIT_FILE: auditFile },
    );
    await runtime.audit.load();
    const { call } = await connect(runtime);
    const created = await call("share_invite_create", { confirm: true });
    expect(created.text).toContain(SHARE_LINK);
    expect(created.text).toContain('"code":"[REDACTED]"');
    const redeemed = await call("share_invite_redeem", { code: INVITE_CODE, confirm: true });
    expect(redeemed.isError).toBe(true);
    expect(redeemed.text).not.toContain(INVITE_CODE);
    await runtime.audit.flush();
    const log = await readFile(auditFile, "utf8");
    expect(log).toContain("share_invite_create");
    expect(log).toContain("share_invite_redeem");
    expect(log).not.toContain(INVITE_CODE);
    expect(log).not.toContain("share.test");
    expect(log).not.toContain(VIN);
  });
});

describe("v1.3 read tools", () => {
  const reads: Array<[string, Record<string, unknown>, string]> = [
    ["service_history", { page: 2, per_page: 50 }, `/api/1/vehicles/${VIN}/service_history?page=2&per_page=50`],
    ["service_history_visit", { service_visit_id: "12345" }, `/api/1/vehicles/${VIN}/service_history/12345`],
    ["share_invites", { page: 1, per_page: 25 }, `/api/1/vehicles/${VIN}/invitations?page=1&per_page=25`],
    [
      "nearby_charging_sites",
      { count: 3, detail: true, radius: 20 },
      `/api/1/vehicles/${VIN}/nearby_charging_sites?count=3&detail=true&radius=20`,
    ],
    ["release_notes", { language: "en", staged: false }, `/api/1/vehicles/${VIN}/release_notes?language=en&staged=false`],
    ["release_notes", {}, `/api/1/vehicles/${VIN}/release_notes`],
    ["energy_site_status", { energy_site_id: "77" }, "/api/1/energy_sites/77/site_status"],
    ["energy_charger_live_status", { energy_site_id: "77" }, "/api/1/energy_sites/77/charger_live_status"],
    ["energy_backup_time_remaining", { energy_site_id: "77" }, "/api/1/energy_sites/77/backup_time_remaining"],
    ["energy_tariff_rate", { energy_site_id: "77" }, "/api/1/energy_sites/77/tariff_rate"],
  ];

  it.each(reads)("%s %j issues one GET", async (name, args, url) => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_READ_ONLY: "1" });
    const { call } = await connect(runtime);
    const result = await call(name, args);
    expect(result.isError).toBe(false);
    expect(upstream(calls).map((item) => `${item.method} ${item.url}`)).toEqual([`GET https://fleet.test${url}`]);
  });

  it("rejects out-of-range pages and unsafe ids", async () => {
    const { runtime, calls } = createTestRuntime(handler);
    const { call } = await connect(runtime);
    for (const [name, args] of [
      ["service_history", { per_page: 51 }],
      ["service_history", { per_page: 0 }],
      ["share_invites", { per_page: 26 }],
      ["service_history_visit", { service_visit_id: "../drivers" }],
      ["service_history_visit", {}],
    ] as const) {
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(upstream(calls)).toEqual([]);
  });

  it("applies the vehicle and energy allowlists", async () => {
    const { runtime, calls } = createTestRuntime(handler);
    const { call } = await connect(runtime, RESTRICTED);
    for (const [name, args] of [
      ["service_history", { vehicle: OTHER_VIN }],
      ["service_history_visit", { vehicle: OTHER_VIN, service_visit_id: "1" }],
      ["energy_site_status", { energy_site_id: "77" }],
      ["energy_tariff_rate", { energy_site_id: "77" }],
    ] as const) {
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(upstream(calls)).toEqual([]);
  });

  it("reads telemetry error VINs with the partner token and filters them per client", async () => {
    const { runtime, calls } = createTestRuntime(handler);
    const open = await connect(runtime);
    expect((await open.call("fleet_telemetry_error_vins")).text).toContain(OTHER_VIN);
    const restricted = await connect(runtime, RESTRICTED);
    const filtered = await restricted.call("fleet_telemetry_error_vins");
    expect(filtered.text).toContain(VIN);
    expect(filtered.text).not.toContain(OTHER_VIN);
    expect(calls.some((item) => item.body.includes("client_credentials"))).toBe(true);
  });

  it("accepts the schedule data vehicle_data endpoints", async () => {
    const { runtime, calls } = createTestRuntime(handler);
    const { call } = await connect(runtime);
    const result = await call("get_vehicle_data", { endpoints: "charge_schedule_data;preconditioning_schedule_data" });
    expect(result.isError).toBe(false);
    expect(upstream(calls)[0]?.url).toContain("endpoints=charge_schedule_data%3Bpreconditioning_schedule_data");
  });
});

describe("v1.3 command parameters", () => {
  const base = { days_of_week: "All", enabled: true, lat: 1, lon: 2 };
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["media_volume_up", {}, {}],
    ["remote_auto_steering_wheel_heat_climate_request", { on: true }, { on: true }],
    ["navigation_gps_request", { lat: 1, lon: 2 }, { lat: 1, lon: 2, order: 1 }],
    ["navigation_gps_request", { lat: 1, lon: 2, order: 2 }, { lat: 1, lon: 2, order: 2 }],
    ["navigation_sc_request", { id: 5 }, { id: 5, order: 1 }],
    ["set_bioweapon_mode", { on: true }, { on: true, manual_override: false }],
    ["set_bioweapon_mode", { on: true, manual_override: true }, { on: true, manual_override: true }],
    ["set_preconditioning_max", { on: true }, { on: true, manual_override: false }],
    ["set_cabin_overheat_protection", { on: true }, { on: true, fan_only: false }],
    ["set_cabin_overheat_protection", { on: true, fan_only: true }, { on: true, fan_only: true }],
    ["add_charge_schedule", base, { ...base, start_enabled: false, end_enabled: false }],
    [
      "add_charge_schedule",
      { ...base, start_time: 60, end_time: 120 },
      { ...base, start_enabled: true, start_time: 60, end_enabled: true, end_time: 120 },
    ],
    [
      "add_charge_schedule",
      { ...base, start_time: 60, end_time: 120, start_enabled: false },
      { ...base, start_enabled: false, end_enabled: true, end_time: 120 },
    ],
    [
      "add_charge_schedule",
      { ...base, start_time: 60, end_time: 120, end_enabled: false },
      { ...base, start_enabled: true, start_time: 60, end_enabled: false },
    ],
  ];

  it.each(cases)("%s %j sends the expected body", async (name, args, body) => {
    const { runtime, calls } = createTestRuntime(handler);
    const { call } = await connect(runtime);
    const result = await call(name, { ...args, confirm: true });
    expect(result.isError).toBe(false);
    expect(JSON.parse(upstream(calls)[0]?.body ?? "null")).toEqual(body);
  });

  it("passes trigger_homelink coordinates and token through", async () => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const { call } = await connect(runtime);
    await call("trigger_homelink", { lat: 1, lon: 2, token: "nonce", confirm: true });
    expect(JSON.parse(upstream(calls)[0]?.body ?? "null")).toEqual({ lat: 1, lon: 2, token: "nonce" });
  });

  it("rejects parental control settings with the wrong case", async () => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const { call } = await connect(runtime);
    const result = await call("parental_controls_enable_setting", { setting: "curfew", enable: true, confirm: true });
    expect(result.isError).toBe(true);
    expect(upstream(calls)).toEqual([]);
  });
});

describe("v1.3 metering, rate limits, and latency", () => {
  it("counts nearby_charging_sites as device data except on 5xx, without using the live-read cap", async () => {
    expect(billedCallKind(`/api/1/vehicles/${VIN}/nearby_charging_sites`)).toBe("live_vehicle_data");
    for (const [status, counted] of [
      [200, 1],
      [404, 1],
      [500, 0],
      [503, 0],
    ] as const) {
      const { runtime } = createTestRuntime((call) =>
        call.url.includes("/nearby_charging_sites") ? jsonResponse({ response: {} }, status) : handler(call),
      );
      const { call } = await connect(runtime);
      await call("nearby_charging_sites");
      const usage = JSON.parse((await call("get_api_usage")).text) as {
        day_counts: { live_vehicle_data: number };
        live_reads_today: number;
      };
      expect(usage.day_counts.live_vehicle_data).toBe(counted);
      expect(usage.live_reads_today).toBe(status === 200 ? 1 : 0);
    }
  });

  async function retryAfterFor(status: number, headers: Record<string, string>): Promise<unknown> {
    const http = new TeslaHttp(async () => new Response("{}", { status, headers }));
    try {
      await http.request({ method: "POST", path: "/x", token: "t", baseUrl: "https://fleet.test" });
    } catch (error) {
      return (error as { details?: { retry_after_ms?: number } }).details?.retry_after_ms;
    } finally {
      http.close();
    }
    throw new Error("expected an HTTP error");
  }

  it("honors RateLimit reset headers alongside Retry-After on 429", async () => {
    expect(await retryAfterFor(429, { "RateLimit-Reset": "7" })).toBe(7000);
    expect(await retryAfterFor(429, { "Retry-After": "3", "RateLimit-Reset": "9" })).toBe(9000);
    expect(await retryAfterFor(429, { "Retry-After": "12", "RateLimit-Reset": "9" })).toBe(12000);
    expect(await retryAfterFor(429, { "RateLimit-Day-Reset": "4", "RateLimit-Minute-Reset": "2" })).toBe(4000);
    const epoch = Math.floor(Date.now() / 1000) + 30;
    const delay = (await retryAfterFor(429, { "RateLimit-Reset": String(epoch) })) as number;
    expect(delay).toBeGreaterThan(20_000);
    expect(delay).toBeLessThanOrEqual(30_000);
    expect(await retryAfterFor(429, { "RateLimit-Reset": "soon" })).toBeUndefined();
    expect(await retryAfterFor(429, {})).toBeUndefined();
    expect(await retryAfterFor(400, { "RateLimit-Reset": "7" })).toBeUndefined();
  });

  it("records the measured vehicle resolve time", async () => {
    const { runtime } = createTestRuntime(async (call) => {
      if (/\/api\/1\/vehicles$/.test(call.url)) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return handler(call);
    });
    const { call } = await connect(runtime);
    await call("flash_lights", { confirm: true });
    const sample = runtime.latency.snapshot().last;
    expect(sample?.resolve_ms).toBeGreaterThanOrEqual(30);
    expect(sample?.total_ms).toBeGreaterThanOrEqual(sample?.resolve_ms ?? Number.POSITIVE_INFINITY);
  });
});

describe("v1.3 tools/list compaction", () => {
  it("keeps every effective annotation and drops only unusable integer bounds", async () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const { client } = await connect(runtime);
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const expected = TOOL_METADATA[tool.name as keyof typeof TOOL_METADATA].annotations;
      const listed = tool.annotations ?? {};
      expect(listed.readOnlyHint ?? false).toBe(expected.readOnlyHint);
      if (!expected.readOnlyHint) {
        expect(listed.destructiveHint ?? true).toBe(expected.destructiveHint);
        expect(listed.idempotentHint ?? false).toBe(expected.idempotentHint);
      }
    }
    expect(JSON.stringify(tools)).not.toContain(String(Number.MAX_SAFE_INTEGER));
  });
});

describe("v1.3 REST-only commands and seat bodies", () => {
  const restOnly: Array<[string, Record<string, unknown>]> = [
    ["navigation_request", { destination: "1 Test Way" }],
    ["navigation_gps_request", { lat: 1, lon: 2 }],
    ["navigation_sc_request", { id: 5 }],
    ["navigation_waypoints_request", { waypoints: "refId:abc" }],
    ["upcoming_calendar_entries", { calendar_data: "{}" }],
  ];

  it("covers every navigation command", () => {
    const navigation = COMMANDS.filter((command) => command.name.startsWith("navigation_"));
    expect(navigation.every((command) => command.restOnly)).toBe(true);
    expect(COMMANDS.filter((command) => command.restOnly).map((command) => command.name).sort()).toEqual(
      restOnly.map(([name]) => name).sort(),
    );
  });

  it.each(restOnly)("%s bypasses the proxy and is billed and audited as before", async (name, args) => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_PROXY_URL: PROXY });
    const { call } = await connect(runtime);
    expect((await call(name, { ...args, confirm: true })).isError).toBe(false);
    expect(upstream(calls).map((item) => item.url)).toEqual([`https://fleet.test/api/1/vehicles/${VIN}/command/${name}`]);
    expect(upstream(calls)[0]?.authorization).toBe("Bearer access-token-value");
    expect((await runtime.usage.snapshot()).day_counts.command).toBe(1);
    expect((await runtime.audit.listForCaller()).entries.map((entry) => entry.tool)).toEqual([name]);
    expect(TOOL_METADATA[name as keyof typeof TOOL_METADATA].needs_proxy).toBe(false);
  });

  it.each(restOnly)("%s keeps the confirm, read-only, and allowlist gates", async (name, args) => {
    for (const [env, profile, extra] of [
      [{}, undefined, {}],
      [{ TESLA_READ_ONLY: "1" }, undefined, { confirm: true }],
      [{}, RESTRICTED, { confirm: true, vehicle: OTHER_VIN }],
    ] as const) {
      const { runtime, calls } = createTestRuntime(handler, { TESLA_PROXY_URL: PROXY, ...env });
      const { call } = await connect(runtime, profile);
      expect((await call(name, { ...args, ...extra })).isError).toBe(true);
      expect(upstream(calls)).toEqual([]);
    }
  });

  it("keeps other commands on the proxy", async () => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_PROXY_URL: PROXY });
    const { call } = await connect(runtime);
    await call("flash_lights", { confirm: true });
    expect(upstream(calls).map((item) => item.url)).toEqual([`${PROXY}/api/1/vehicles/${VIN}/command/flash_lights`]);
  });

  it("routes navigation inside a compound workflow to the Fleet API", async () => {
    const { runtime, calls } = createTestRuntime(handler, { TESLA_PROXY_URL: PROXY });
    const { call } = await connect(runtime);
    await call("prepare_for_departure", { destination: { lat: 1, lon: 2 }, precondition_climate: true, confirm: true });
    const commands = upstream(calls)
      .map((item) => item.url)
      .filter((url) => url.includes("/command/"));
    expect(commands).toContain(`https://fleet.test/api/1/vehicles/${VIN}/command/navigation_gps_request`);
    expect(commands).toContain(`${PROXY}/api/1/vehicles/${VIN}/command/auto_conditioning_start`);
  });

  const seats: Array<[string, Record<string, unknown>]> = [
    ["remote_seat_heater_request", { seat_position: 0, level: 3 }],
    ["remote_seat_heater_request", { seat_position: 8, level: 1 }],
    ["remote_seat_cooler_request", { seat_position: 2, seat_cooler_level: 1 }],
    ["remote_auto_seat_climate_request", { auto_seat_position: 2, auto_climate_on: true }],
  ];

  it.each(seats)("%s sends the documented body %j", async (name, body) => {
    const { runtime, calls } = createTestRuntime(handler);
    const { call } = await connect(runtime);
    expect((await call(name, { ...body, confirm: true })).isError).toBe(false);
    expect(JSON.parse(upstream(calls)[0]?.body ?? "null")).toEqual(body);
  });
});
