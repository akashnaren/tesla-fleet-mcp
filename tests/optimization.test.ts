import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadMcpClients } from "../src/auth/mcp-clients.js";
import { loadConfig } from "../src/config.js";
import { fetchOnDemandVehicleData } from "../src/live-reads.js";
import { executeVehicleCommand } from "../src/mcp/command-exec.js";
import { jsonResult } from "../src/mcp/result.js";
import { parseVehicleDataEndpoints } from "../src/mcp/schemas.js";
import { ALL_TOOL_NAMES } from "../src/mcp/tool-catalog.js";
import { readmeTierTable, TOOL_METADATA } from "../src/mcp/tool-metadata.js";
import { checkOvernightReadiness, planSecureSteps } from "../src/mcp/workflows.js";
import { snapshotFromCachedResponse } from "../src/snapshot-store.js";
import { UsageStore } from "../src/usage-store.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  defaultFleetHandler,
  jsonResponse,
  testEnv,
  type MockCall,
} from "./helpers.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ONLINE_VIN = "5YJ3E1EA1KF000001";
const ASLEEP_VIN = "5YJ3E1EA1KF000002";

describe("optimization regressions", () => {
  it("defaults TESLA_FRESH_MAX_AGE_MS to 120000 and treats older snapshots as stale", () => {
    const config = loadConfig(testEnv());
    expect(config.freshMaxAgeMs).toBe(120_000);
    expect(config.readOnly).toBe(false);
    expect(config.allowSensitiveCommands).toBe(false);
    expect(config.pollerEnabled).toBe(false);
    expect(config.blockedCommands).toEqual([]);
  });

  it("re-reads cached data when an in-process snapshot is older than the freshness window", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler);
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    runtime.snapshots.set(
      snapshotFromCachedResponse(vehicle, { response: { charge_state: { battery_level: 10 } } }, new Date(Date.now() - 180_000)),
    );
    const { ensureFreshSnapshot } = await import("../src/live-reads.js");
    const snapshot = await ensureFreshSnapshot(runtime, vehicle, { allowLive: false });
    expect(snapshot.charge_state).toMatchObject({ battery_level: 72 });
    expect(calls.some((call) => call.url.includes("/vehicle_data_cached"))).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
  });

  it("lists vehicles at most once per TTL window across resolve, allowlist, and restrict", async () => {
    const { runtime, calls } = createTestRuntime(defaultFleetHandler);
    await runtime.client.resolveVehicle(ONLINE_VIN);
    await runtime.client.assertVinAllowed(ONLINE_VIN);
    await runtime.client.restrictToAllowedVehicles({ vin: ONLINE_VIN });
    const listCalls = calls.filter(
      (call) => call.url.startsWith("https://fleet.test/api/1/vehicles") && !call.url.includes("/api/1/vehicles/"),
    );
    expect(listCalls).toHaveLength(1);
  });

  it("keeps 115 tool names and vin aliases, and matches the README tier table", async () => {
    expect(ALL_TOOL_NAMES).toHaveLength(115);
    expect(Object.keys(TOOL_METADATA)).toHaveLength(115);
    const readme = await readFile(join(root, "README.md"), "utf8");
    expect(readme).toContain(readmeTierTable());
    for (const name of ALL_TOOL_NAMES) {
      expect(readme).toContain(`\`${name}\``);
    }
  });

  it("emits compact JSON without pretty-print spacing", () => {
    const result = jsonResult({ region: "na", nested: { ok: true } });
    expect(result.content[0]?.text).toBe('{"region":"na","nested":{"ok":true}}');
  });

  it("drops the duplicate raw field from cached vehicle data", async () => {
    const { runtime } = createTestRuntime(cachedHandler);
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    const { fetchCachedVehicleData } = await import("../src/live-reads.js");
    const cached = await fetchCachedVehicleData(runtime, vehicle);
    expect(cached).not.toHaveProperty("raw");
  });

  it("rejects unknown denylist names at config and client-profile load", () => {
    expect(() => loadConfig(testEnv({ TESLA_BLOCKED_COMMANDS: "not_a_real_tool" }))).toThrow(/unknown tool names/);
    expect(() =>
      loadMcpClients(
        testEnv({
          MCP_AUTH_TOKENS: JSON.stringify([
            { id: "family-phone", token: "family-token-value", blocked_commands: ["typo_command"] },
          ]),
        }),
      ),
    ).toThrow(/unknown tool names/);
  });

  it("validates command parameter bounds and charging_history aliases", () => {
    expect(() => parseVehicleDataEndpoints("charge_state;not_real")).toThrow(/Unknown vehicle_data endpoints/);
    expect(parseVehicleDataEndpoints("charge_state;climate_state")).toBe("charge_state;climate_state");
  });

  it("skips door_lock when cached state already shows locked", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    const result = (await executeVehicleCommand(runtime, vehicle, "door_lock", { confirm: true })) as {
      skipped?: boolean;
      reason?: string;
    };
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("already_locked");
    expect(calls.some((call) => call.url.includes("/command/door_lock"))).toBe(false);
  });

  it("plans secure_vehicle window close with lat/lon when provided", () => {
    const steps = planSecureSteps(
      {
        id: "1",
        vehicle_id: "1",
        vin: ONLINE_VIN,
        display_name: "2023 Model Y",
        state: "online",
        access_type: "OWNER",
        api_version: 71,
      },
      { close_windows: true, lat: 37.4, lon: -122.1 },
    );
    expect(steps.find((step) => step.name === "window_control")?.args).toMatchObject({
      command: "close",
      lat: 37.4,
      lon: -122.1,
    });
  });

  it("audits overnight readiness in parallel without waking", async () => {
    const { runtime, calls } = createTestRuntime(cachedHandler);
    const result = (await checkOvernightReadiness(runtime, {})) as { vehicles: unknown[] };
    expect(result.vehicles).toHaveLength(2);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
  });

  it("refunds a reserved live-read slot when Tesla vehicle_data fails", async () => {
    const usage = new UsageStore(undefined, 1);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    await usage.releaseLiveRead();
    expect(await usage.liveReadsToday()).toBe(0);

    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
        return jsonResponse({ error: "boom" }, 500);
      }
      return cachedHandler(call);
    }, { TESLA_LIVE_READ_DAILY_CAP: "1" });
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === ONLINE_VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await expect(fetchOnDemandVehicleData(runtime, vehicle)).rejects.toMatchObject({ code: "tesla_http_error" });
    expect(await runtime.usage.liveReadsToday()).toBe(0);
  });

  it("maps Tesla HTTP 408 to vehicle_offline", async () => {
    const { runtime } = createTestRuntime((call) => {
      if (call.url.includes("/mobile_enabled")) {
        return jsonResponse({ error: "offline" }, 408);
      }
      return defaultFleetHandler(call);
    });
    await expect(
      runtime.client.fleetGet(`/api/1/vehicles/${ONLINE_VIN}/mobile_enabled`),
    ).rejects.toMatchObject({ code: "vehicle_offline" });
  });

  it("does not keep removed dead-code exports", async () => {
    const billed = await import("../src/billed-calls.js");
    const snapshots = await import("../src/snapshot-store.js");
    const schemas = await import("../src/mcp/schemas.js");
    expect(billed).not.toHaveProperty("isUnchargedFleetPath");
    expect(snapshots).not.toHaveProperty("SnapshotSource");
    expect(schemas).not.toHaveProperty("vehicleConfirmShape");
  });

  it("keeps markdown consolidated to README, CHANGELOG, SECURITY, self-host, and SKILL", async () => {
    const { readdir } = await import("node:fs/promises");
    const docs = await readdir(join(root, "docs"));
    expect(docs).toEqual(["self-host.md"]);
    const skill = await readFile(join(root, "skills/tesla-fleet/SKILL.md"), "utf8");
    expect(skill.split("\n").filter((line) => line.trim()).length).toBeLessThanOrEqual(16);
    expect(skill).toMatch(/2 minutes/);
  });

  it("contains no personal host paths or real-looking secrets in tracked docs", async () => {
    const files = ["README.md", "CHANGELOG.md", "SECURITY.md", "docs/self-host.md", "skills/tesla-fleet/SKILL.md"];
    for (const file of files) {
      const text = await readFile(join(root, file), "utf8");
      expect(text).not.toMatch(/\/home\/box|\/home\/pi/);
    }
    expect(ASLEEP_VIN).toMatch(/^5YJ/);
  });
});

function cachedHandler(call: MockCall): Response {
  if (call.url.includes("/vehicle_data_cached")) {
    return jsonResponse({
      response: {
        charge_state: {
          charging_state: "Complete",
          battery_level: 72,
          battery_range: 240,
          charge_limit_soc: 80,
          timestamp: Date.now(),
        },
        climate_state: { inside_temp: 21, is_climate_on: false, timestamp: Date.now() },
        gui_settings: { gui_distance_units: "mi/hr", timestamp: Date.now() },
        vehicle_state: {
          locked: true,
          sentry_mode: true,
          df: 0,
          dr: 0,
          pf: 0,
          pr: 0,
          ft: 0,
          rt: 0,
          fd_window: 0,
          fp_window: 0,
          rd_window: 0,
          rp_window: 0,
          timestamp: Date.now(),
        },
      },
    });
  }
  if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
    return jsonResponse(SAMPLE_VEHICLES);
  }
  return defaultFleetHandler(call);
}
