import { describe, expect, it } from "vitest";
import { runWithClient } from "../src/client-context.js";
import {
  apiBudgetReport,
  checkOvernightReadiness,
  checkTripReadiness,
  estimateChargeTime,
  fleetSummary,
  prepareForDeparture,
  secureVehicle,
} from "../src/mcp/workflows.js";
import type { McpClientProfile } from "../src/types.js";
import {
  SAMPLE_VEHICLES,
  createTestRuntime,
  grantDadAccess,
  jsonResponse,
  type MockCall,
} from "./helpers.js";

const ONLINE_VIN = "7SAYGDEE5PA042427";
const ASLEEP_VIN = "7SAYGDEE1RF152509";

const READY_CACHE = {
  response: {
    charge_state: {
      charging_state: "Complete",
      battery_level: 80,
      battery_range: 240,
      charge_limit_soc: 80,
      charger_power: 0,
      conn_charge_cable: "IEC",
      timestamp: Date.now(),
    },
    climate_state: { inside_temp: 21, is_climate_on: false, timestamp: Date.now() },
    gui_settings: { gui_distance_units: "mi/hr", timestamp: Date.now() },
    vehicle_state: {
      locked: true,
      sentry_mode: true,
      odometer: 12000,
      car_version: "2026.1.1",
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
};

describe("workflow and readiness tools", () => {
  it("builds a zero-wake fleet summary from list plus cached reads", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler);
    await grantDadAccess(runtime);
    const summary = (await fleetSummary(runtime)) as {
      vehicles: Array<{ vin: string; battery_level: number | null; locked: boolean | null }>;
      woke_vehicle: boolean;
      live_vehicle_data: boolean;
    };
    expect(summary.vehicles).toHaveLength(2);
    expect(summary.vehicles[0]?.battery_level).toBe(80);
    expect(summary.vehicles[0]?.locked).toBe(true);
    expect(summary.woke_vehicle).toBe(false);
    expect(summary.live_vehicle_data).toBe(false);
    expect(billedOrWake(calls)).toEqual([]);
  });

  it("honors the per-client VIN allowlist in fleet_summary", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler);
    const client: McpClientProfile = {
      id: "family-phone",
      token: "family-token-value",
      defaultVehicle: ONLINE_VIN,
      readOnly: true,
      allowSensitiveCommands: undefined,
      allowedVehicles: [ONLINE_VIN],
      allowEnergy: undefined,
      blockedCommands: undefined,
    };
    const summary = (await runWithClient(client, () => fleetSummary(runtime))) as {
      vehicles: Array<{ vin: string }>;
    };
    expect(summary.vehicles.map((vehicle) => vehicle.vin)).toEqual([ONLINE_VIN]);
    expect(calls.some((call) => call.url.includes(ASLEEP_VIN))).toBe(false);
  });

  it("does not treat missing or stale cache as trip-ready", async () => {
    const missing = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data_cached")) {
        return jsonResponse({ error: "not found" }, 404);
      }
      return workflowFleetHandler(call);
    });
    const missingResult = (await checkTripReadiness(missing.runtime, {
      vin: ONLINE_VIN,
      trip_miles: 10,
    })) as { ready: boolean; blockers: string[] };
    expect(missingResult.ready).toBe(false);
    expect(missingResult.blockers.join(" ")).toMatch(/cache|missing/i);

    const stale = createTestRuntime((call) => {
      if (call.url.includes("/vehicle_data_cached")) {
        return jsonResponse({
          response: {
            ...READY_CACHE.response,
            charge_state: { ...READY_CACHE.response.charge_state, timestamp: 1_600_000_000 },
          },
        });
      }
      return workflowFleetHandler(call);
    });
    const staleResult = (await checkTripReadiness(stale.runtime, {
      vin: ONLINE_VIN,
      trip_miles: 10,
    })) as { ready: boolean; blockers: string[] };
    expect(staleResult.ready).toBe(false);
    expect(staleResult.blockers).toContain("stale_snapshot");
    expect(billedOrWake(missing.calls)).toEqual([]);
    expect(billedOrWake(stale.calls)).toEqual([]);
  });

  it("reports trip readiness from cached range without waking", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler);
    const result = (await checkTripReadiness(runtime, {
      vin: ONLINE_VIN,
      trip_miles: 40,
      round_trip: true,
      reserve_percent: 20,
    })) as { ready: boolean; margin_miles: number | null; required_miles: number };
    expect(result.required_miles).toBe(80);
    expect(result.ready).toBe(true);
    expect(result.margin_miles).toBeGreaterThan(0);
    expect(billedOrWake(calls)).toEqual([]);
  });

  it("audits overnight readiness for every allowed vehicle", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler);
    await grantDadAccess(runtime);
    const result = (await checkOvernightReadiness(runtime, {})) as {
      all_ready: boolean;
      vehicles: Array<{ vin: string; ready: boolean }>;
    };
    expect(result.vehicles).toHaveLength(2);
    expect(result.all_ready).toBe(true);
    expect(billedOrWake(calls)).toEqual([]);
  });

  it("estimates charge time from cache and flags default charger assumptions", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler);
    const result = (await estimateChargeTime(runtime, { vin: ONLINE_VIN, target_percent: 90 })) as {
      current_percent: number | null;
      estimated_minutes: number | null;
      notes: string[];
    };
    expect(result.current_percent).toBe(80);
    expect(result.estimated_minutes).toBeGreaterThan(0);
    expect(result.notes.join(" ")).toMatch(/11\.5|unconfirmed/i);
    expect(billedOrWake(calls)).toEqual([]);
  });

  it("reports local API budget from billed counts and published prices", async () => {
    const { runtime } = createTestRuntime(workflowFleetHandler);
    await runtime.usage.recordBilled("wake");
    await runtime.usage.recordBilled("command");
    await runtime.usage.recordBilled("live_vehicle_data");
    const report = (await apiBudgetReport(runtime, 10)) as {
      month_to_date: { estimated_usd: number };
      remaining_live_read_daily_cap: number;
    };
    expect(report.month_to_date.estimated_usd).toBe(0.023);
    expect(report.remaining_live_read_daily_cap).toBe(20);
  });

  it("returns a dry-run departure plan without waking or commanding", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler);
    const result = (await prepareForDeparture(runtime, {
      vin: ONLINE_VIN,
      destination: "1 Example Street",
      precondition_climate: true,
      target_temp_f: 70,
      dry_run: true,
    })) as { dry_run: boolean; executed: unknown[]; planned_steps: Array<{ name: string }> };
    expect(result.dry_run).toBe(true);
    expect(result.executed).toEqual([]);
    expect(result.planned_steps.map((step) => step.name)).toEqual([
      "auto_conditioning_start",
      "set_temps",
      "navigation_request",
    ]);
    expect(billedOrWake(calls)).toEqual([]);
  });

  it("aborts prepare_for_departure with zero commands when a sub-command is blocked", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler, {
      TESLA_BLOCKED_COMMANDS: "set_temps",
    });
    const result = (await prepareForDeparture(runtime, {
      vin: ONLINE_VIN,
      precondition_climate: true,
      target_temp_c: 21,
      confirm: true,
    })) as { aborted: boolean; executed: unknown[]; blocked_command: string };
    expect(result.aborted).toBe(true);
    expect(result.executed).toEqual([]);
    expect(result.blocked_command).toBe("set_temps");
    expect(billedOrWake(calls)).toEqual([]);
  });

  it("aborts secure_vehicle when window_control is sensitive-blocked", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler, {
      TESLA_ALLOW_SENSITIVE_COMMANDS: "0",
    });
    const result = (await secureVehicle(runtime, {
      vin: ONLINE_VIN,
      close_windows: true,
      confirm: true,
    })) as { aborted: boolean; executed: unknown[]; blocked_command: string };
    expect(result.aborted).toBe(true);
    expect(result.executed).toEqual([]);
    expect(result.blocked_command).toBe("window_control");
    expect(calls.some((call) => call.url.includes("/command/") || call.url.endsWith("/wake_up"))).toBe(false);
  });

  it("does not wake an asleep car unless wake_if_asleep is true", async () => {
    const { runtime, calls } = createTestRuntime(workflowFleetHandler);
    await grantDadAccess(runtime);
    const result = (await secureVehicle(runtime, {
      vin: ASLEEP_VIN,
      close_windows: false,
      confirm: true,
    })) as { error: string; executed: unknown[] };
    expect(result.error).toBe("vehicle_asleep");
    expect(result.executed).toEqual([]);
    expect(calls.some((call) => call.url.endsWith("/wake_up"))).toBe(false);
  });

  it("stops on the first car-side failure and reports executed steps", async () => {
    const { runtime, calls } = createTestRuntime((call) => {
      if (call.url.includes("/command/door_lock")) {
        return jsonResponse({ response: { result: true, reason: "" } });
      }
      if (call.url.includes("/command/set_sentry_mode")) {
        return jsonResponse({ error: "failed" }, 500);
      }
      return workflowFleetHandler(call);
    }, { TESLA_ALLOW_SENSITIVE_COMMANDS: "1" });
    const result = (await secureVehicle(runtime, {
      vin: ONLINE_VIN,
      close_windows: false,
      enable_sentry: true,
      confirm: true,
    })) as { ok: boolean; executed: Array<{ name: string; ok: boolean }>; retried: boolean };
    expect(result.ok).toBe(false);
    expect(result.executed.map((step) => step.name)).toEqual(["door_lock", "set_sentry_mode"]);
    expect(result.executed[1]?.ok).toBe(false);
    expect(result.retried).toBe(false);
    expect(calls.filter((call) => call.url.includes("/command/set_sentry_mode"))).toHaveLength(1);
  });
});

function workflowFleetHandler(call: MockCall): Response {
  if (call.url.startsWith("https://auth.test/oauth2/v3/token")) {
    return jsonResponse({
      access_token: "access-token-value",
      refresh_token: "refresh-token-rotated",
      expires_in: 3600,
      token_type: "Bearer",
    });
  }
  if (call.url.startsWith("https://fleet.test/api/1/vehicles") && call.method === "GET" && !call.url.includes("/api/1/vehicles/")) {
    return jsonResponse(SAMPLE_VEHICLES);
  }
  if (call.url.includes("/vehicle_data_cached")) {
    return jsonResponse(READY_CACHE);
  }
  if (call.url.includes("/command/") || call.url.endsWith("/wake_up")) {
    return jsonResponse({ response: { result: true, reason: "" } });
  }
  return jsonResponse({ response: { ok: true, url: call.url } });
}

function billedOrWake(calls: MockCall[]): MockCall[] {
  return calls.filter(
    (call) =>
      call.url.endsWith("/wake_up") ||
      call.url.includes("/command/") ||
      (call.url.includes("/vehicle_data") && !call.url.includes("vehicle_data_cached")),
  );
}
