import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEFAULT_MONTHLY_CREDIT_USD, estimateUsageUsd, FLEET_API_PRICES_USD, roundUsd } from "../api-pricing.js";
import { effectiveSafety, hasVehicleAllowlist } from "../client-context.js";
import { snapshotDataIsFresh } from "../freshness.js";
import { ensureFreshSnapshot } from "../live-reads.js";
import type { Runtime } from "../runtime.js";
import { assertSafeToExecute, safetyLevelFor } from "../safety.js";
import type { ServedSnapshot, SnapshotWriteStatus } from "../snapshot-store.js";
import { vehicleStateFromPayload } from "../tesla/client.js";
import { AppError, type VehicleSummary } from "../types.js";
import type { UsageCounts } from "../usage-store.js";
import {
  extractCachedFields,
  fahrenheitToCelsius,
  snapshotAgeSeconds,
  type CachedVehicleFields,
} from "./cached-fields.js";
import { COMMANDS } from "./commands.js";
import { errorResult, jsonResult, structuredResult } from "./result.js";
import { confirmField, latField, lonField, optionalLatField, optionalLonField, vehicleField } from "./schemas.js";
import { REQUIRED_WORKFLOW_COMMAND_TOOLS, REQUIRED_WORKFLOW_READ_TOOLS } from "./tool-catalog.js";
import { metadataFor } from "./tool-metadata.js";

export { REQUIRED_WORKFLOW_COMMAND_TOOLS, REQUIRED_WORKFLOW_READ_TOOLS };

const DEFAULT_AC_CHARGER_KW = 11.5;
const TYPICAL_AC_CHARGER_KW = 7.6;

const vinField = z
  .string()
  .optional()
  .describe("Alias of vehicle.");

interface CachedVehicleView {
  vehicle: VehicleSummary;
  snapshot: ServedSnapshot | null;
  fields: CachedVehicleFields | null;
  snapshot_age_seconds: number | null;
  cache_error: { code: string; message: string } | null;
  stale: boolean;
}

interface PlannedStep {
  name: string;
  args: Record<string, unknown>;
}

interface StepResult {
  name: string;
  ok: boolean;
  skipped?: boolean;
  result?: unknown;
  error?: { code: string; message: string };
  note?: string;
}

export function registerWorkflowTools(server: McpServer, runtime: Runtime): void {
  server.registerTool(
    "fleet_summary",
    { description: metadataFor("fleet_summary").description, annotations: metadataFor("fleet_summary").annotations },
    async () => {
      try {
        return structuredResult(await fleetSummary(runtime));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "check_trip_readiness",
    {
      description: metadataFor("check_trip_readiness").description,
      annotations: metadataFor("check_trip_readiness").annotations,
      inputSchema: {
        vin: vinField,
        vehicle: vehicleField,
        trip_miles: z.number().positive(),
        round_trip: z.boolean().optional().describe("Defaults to true."),
        reserve_percent: z.number().min(5).max(50).optional().describe("Defaults to 20. Range 5..50."),
        departure_minutes_from_now: z.number().min(0).optional(),
      },
    },
    async (args) => runStructuredTool(() => checkTripReadiness(runtime, args)),
  );

  server.registerTool(
    "check_overnight_readiness",
    {
      description: metadataFor("check_overnight_readiness").description,
      annotations: metadataFor("check_overnight_readiness").annotations,
      inputSchema: {
        vin: vinField,
        vehicle: vehicleField,
      },
    },
    async (args) => runStructuredTool(() => checkOvernightReadiness(runtime, args)),
  );

  server.registerTool(
    "estimate_charge_time",
    {
      description: metadataFor("estimate_charge_time").description,
      annotations: metadataFor("estimate_charge_time").annotations,
      inputSchema: {
        vin: vinField,
        vehicle: vehicleField,
        target_percent: z.number().min(1).max(100).optional(),
        charger_kw: z.number().positive().optional(),
      },
    },
    async (args) => runStructuredTool(() => estimateChargeTime(runtime, args)),
  );

  server.registerTool(
    "get_api_budget_report",
    {
      description: metadataFor("get_api_budget_report").description,
      annotations: metadataFor("get_api_budget_report").annotations,
      inputSchema: {
        monthly_credit_usd: z.number().positive().optional().describe("Defaults to 10."),
      },
    },
    async (args) => runTool(() => apiBudgetReport(runtime, args.monthly_credit_usd)),
  );

  server.registerTool(
    "prepare_for_departure",
    {
      description: metadataFor("prepare_for_departure").description,
      annotations: metadataFor("prepare_for_departure").annotations,
      inputSchema: {
        vin: vinField,
        vehicle: vehicleField,
        destination: z
          .union([z.string(), z.object({ lat: latField, lon: lonField })])
          .optional()
          .describe("Address text or {lat, lon}."),
        precondition_climate: z.boolean().optional(),
        target_temp_f: z.number().min(59).max(82).optional(),
        target_temp_c: z.number().min(15).max(28).optional(),
        seat_heater_level: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
        wake_if_asleep: z.boolean().optional(),
        dry_run: z.boolean().optional(),
        confirm: confirmField,
      },
    },
    async (args) => runStructuredTool(() => prepareForDeparture(runtime, args as Record<string, unknown>)),
  );

  server.registerTool(
    "secure_vehicle",
    {
      description: metadataFor("secure_vehicle").description,
      annotations: metadataFor("secure_vehicle").annotations,
      inputSchema: {
        vin: vinField,
        vehicle: vehicleField,
        close_windows: z.boolean().optional().describe("Defaults to true."),
        enable_sentry: z.boolean().optional().describe("Defaults to false."),
        lat: optionalLatField,
        lon: optionalLonField,
        wake_if_asleep: z.boolean().optional(),
        dry_run: z.boolean().optional(),
        confirm: confirmField,
      },
    },
    async (args) => runStructuredTool(() => secureVehicle(runtime, args as Record<string, unknown>)),
  );

  server.registerTool(
    "prepare_drive",
    {
      description: metadataFor("prepare_drive").description,
      annotations: metadataFor("prepare_drive").annotations,
      inputSchema: {
        vin: vinField,
        vehicle: vehicleField,
        destination: z.union([z.string().max(200), z.object({ lat: latField, lon: lonField })]).optional(),
        trip_miles: z.number().positive().max(2000).optional(),
        precondition_climate: z.boolean().optional(),
        target_temp_f: z.number().min(59).max(82).optional(),
        target_temp_c: z.number().min(15).max(28).optional(),
        wake_if_asleep: z.boolean().optional(),
        dry_run: z.boolean().optional(),
        confirm: confirmField,
      },
    },
    async (args) => runStructuredTool(() => prepareDrive(runtime, args as Record<string, unknown>)),
  );

  server.registerTool(
    "get_charging_summary",
    {
      description: metadataFor("get_charging_summary").description,
      annotations: metadataFor("get_charging_summary").annotations,
      inputSchema: {
        vin: vinField,
        vehicle: vehicleField,
        start_time: z.string().max(40).optional(),
        end_time: z.string().max(40).optional(),
      },
    },
    async (args) => runStructuredTool(() => getChargingSummary(runtime, args)),
  );

  server.registerTool(
    "get_command_audit_log",
    {
      description: metadataFor("get_command_audit_log").description,
      annotations: metadataFor("get_command_audit_log").annotations,
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async (args) => runTool(() => runtime.audit.listForCaller(args.limit ?? 50)),
  );

  server.registerTool(
    "get_call_friction_log",
    {
      description: metadataFor("get_call_friction_log").description,
      annotations: metadataFor("get_call_friction_log").annotations,
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async (args) => runTool(async () => runtime.callLog.listForCaller(args.limit ?? 50)),
  );
}

export async function fleetSummary(runtime: Runtime): Promise<unknown> {
  const vehicles = await runtime.client.listVehicles();
  const views = await Promise.all(vehicles.map((vehicle) => loadCachedView(runtime, vehicle)));
  const usage = await runtime.usage.snapshot();
  return withSnapshotWriteStatus(runtime, {
    vehicles: views.map((view) => summarizeVehicle(view)),
    api_usage_summary: usageSummary(usage.day_counts, usage.month_counts),
    woke_vehicle: false,
    live_vehicle_data: false,
  });
}

export async function checkTripReadiness(
  runtime: Runtime,
  args: {
    vin?: string;
    vehicle?: string;
    trip_miles: number;
    round_trip?: boolean;
    reserve_percent?: number;
    departure_minutes_from_now?: number;
  },
): Promise<unknown> {
  const view = await loadSelectedView(runtime, args.vin ?? args.vehicle);
  const roundTrip = args.round_trip !== false;
  const reservePercent = args.reserve_percent ?? 20;
  const tripMiles = args.trip_miles * (roundTrip ? 2 : 1);
  const blockers: string[] = [];
  collectCacheBlockers(view, blockers);

  const fields = view.fields;
  const rated = fields?.rated_range_miles ?? null;
  const battery = fields?.battery_level ?? null;
  const fullRange = rated !== null && battery !== null && battery > 0 ? rated / (battery / 100) : null;
  const reserveMiles = fullRange !== null ? fullRange * (reservePercent / 100) : null;
  const usableRange = rated !== null && reserveMiles !== null ? rated - reserveMiles : null;
  const margin = usableRange !== null ? usableRange - tripMiles : null;
  const ready = blockers.length === 0 && margin !== null && margin >= 0;

  if (fields?.plugged_in === false && margin !== null && margin < 0) {
    blockers.push("low_battery_unplugged");
  }
  if (fields && fields.doors_open.length > 0) {
    blockers.push(`doors_ajar:${fields.doors_open.join(",")}`);
  }
  if (fields?.trunk_open === true) {
    blockers.push("trunk_open");
  }
  if (fields?.frunk_open === true) {
    blockers.push("frunk_open");
  }
  if (fields?.tire_pressure_warning === true) {
    blockers.push("tire_pressure_warning");
  }
  if (fields?.software_update_active === true) {
    blockers.push("software_update_active");
  }

  const chargeNeededPercent =
    fullRange !== null && battery !== null && tripMiles + (reserveMiles ?? 0) > rated!
      ? Math.max(0, Math.ceil(((tripMiles + (reserveMiles ?? 0)) / fullRange) * 100) - battery)
      : 0;
  const chargeEstimate = estimateChargeMinutes(fields, battery, chargeNeededPercent > 0 ? battery! + chargeNeededPercent : battery);

  return withSnapshotWriteStatus(runtime, {
    vin: view.vehicle.vin,
    display_name: view.vehicle.display_name,
    ready: ready && blockers.length === 0,
    trip_miles: args.trip_miles,
    round_trip: roundTrip,
    required_miles: tripMiles,
    reserve_percent: reservePercent,
    rated_range_miles: rated,
    battery_level: battery,
    margin_miles: margin === null ? null : round1(margin),
    estimated_arrival_percent:
      fullRange !== null && battery !== null ? Math.max(0, round1(battery - (tripMiles / fullRange) * 100)) : null,
    charge_needed_percent: chargeNeededPercent,
    estimated_charge_minutes: chargeEstimate.minutes,
    charge_estimate_notes: chargeEstimate.notes,
    departure_minutes_from_now: args.departure_minutes_from_now ?? null,
    blockers,
    snapshot_age_seconds: view.snapshot_age_seconds,
    stale: view.stale,
    woke_vehicle: false,
    live_vehicle_data: false,
  });
}

export async function checkOvernightReadiness(
  runtime: Runtime,
  args: { vin?: string; vehicle?: string },
): Promise<unknown> {
  const selector = args.vin ?? args.vehicle;
  const vehicles = selector
    ? [await runtime.client.resolveVehicle(selector)]
    : await runtime.client.listVehicles();
  const results = await Promise.all(
    vehicles.map(async (vehicle) => {
      await runtime.client.assertVinAllowed(vehicle.vin);
      return overnightVehicle(await loadCachedView(runtime, vehicle));
    }),
  );
  return withSnapshotWriteStatus(runtime, {
    all_ready: results.length > 0 && results.every((item) => item.ready),
    vehicles: results,
    woke_vehicle: false,
    live_vehicle_data: false,
  });
}

export async function estimateChargeTime(
  runtime: Runtime,
  args: { vin?: string; vehicle?: string; target_percent?: number; charger_kw?: number },
): Promise<unknown> {
  const view = await loadSelectedView(runtime, args.vin ?? args.vehicle);
  const fields = view.fields;
  const current = fields?.battery_level ?? null;
  const target = args.target_percent ?? fields?.charge_limit_soc ?? 80;
  const charger = resolveChargerKw(fields, args.charger_kw);
  const notes = [...charger.notes];
  if (view.cache_error) {
    notes.push(view.cache_error.message);
  }
  if (view.stale) {
    notes.push("Cached snapshot is stale. Estimate may be outdated.");
  }
  if (current === null) {
    notes.push("battery_level is missing from cache.");
  }

  const fullRange =
    fields?.rated_range_miles !== null && current !== null && current > 0
      ? fields!.rated_range_miles! / (current / 100)
      : null;
  const remainingPercent = current === null ? null : Math.max(0, target - current);
  const estimatedKwh =
    remainingPercent !== null && fullRange !== null ? round1((remainingPercent / 100) * fullRange * 0.3) : null;
  if (estimatedKwh !== null) {
    notes.push("kWh uses an unconfirmed 0.3 kWh/mile conversion from rated range.");
  }
  const minutes =
    remainingPercent === 0
      ? 0
      : estimatedKwh !== null && charger.kw > 0
        ? Math.ceil((estimatedKwh / charger.kw) * 60)
        : fields?.minutes_to_full_charge ?? null;

  return withSnapshotWriteStatus(runtime, {
    vin: view.vehicle.vin,
    display_name: view.vehicle.display_name,
    current_percent: current,
    target_percent: target,
    estimated_kwh_needed: estimatedKwh,
    estimated_minutes: minutes,
    estimated_hours: minutes === null ? null : round1(minutes / 60),
    plugged_in: fields?.plugged_in ?? null,
    charging: fields?.charging_state?.toLowerCase() === "charging",
    charger_kw: charger.kw,
    snapshot_age_seconds: view.snapshot_age_seconds,
    stale: view.stale,
    notes,
    woke_vehicle: false,
    live_vehicle_data: false,
  });
}

export async function apiBudgetReport(runtime: Runtime, monthlyCreditUsd?: number): Promise<unknown> {
  const credit = monthlyCreditUsd ?? DEFAULT_MONTHLY_CREDIT_USD;
  const usage = await runtime.usage.snapshot();
  const todayUsd = roundUsd(estimateUsageUsd(usage.day_counts));
  const monthUsd = roundUsd(estimateUsageUsd(usage.month_counts));
  const remaining = roundUsd(Math.max(0, credit - monthUsd));
  const now = new Date();
  const dayOfMonth = now.getUTCDate();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const dailyAverage = dayOfMonth > 0 ? monthUsd / dayOfMonth : 0;
  return {
    day: usage.day,
    month: usage.month,
    prices_usd: FLEET_API_PRICES_USD,
    monthly_credit_usd: credit,
    today: { counts: usage.day_counts, estimated_usd: todayUsd },
    month_to_date: {
      counts: usage.month_counts,
      estimated_usd: monthUsd,
      by_category_usd: {
        live_vehicle_data: roundUsd(usage.month_counts.live_vehicle_data * FLEET_API_PRICES_USD.live_vehicle_data),
        command: roundUsd(usage.month_counts.command * FLEET_API_PRICES_USD.command),
        wake: roundUsd(usage.month_counts.wake * FLEET_API_PRICES_USD.wake),
      },
    },
    remaining_credit_usd: remaining,
    percent_of_credit_used: credit > 0 ? round1((monthUsd / credit) * 100) : null,
    daily_average_burn_usd: roundUsd(dailyAverage),
    projected_month_end_usd: roundUsd(dailyAverage * daysInMonth),
    live_reads_today: usage.live_reads_today,
    live_read_daily_cap: usage.live_read_daily_cap,
    remaining_live_read_daily_cap: Math.max(0, usage.live_read_daily_cap - usage.live_reads_today),
    notes: [
      "Estimates use locally counted billed calls and Tesla published rates. They are not Tesla's invoice.",
      "GET /vehicles and vehicle_data_cached are not billed.",
    ],
    woke_vehicle: false,
    live_vehicle_data: false,
  };
}

export async function prepareForDeparture(runtime: Runtime, args: Record<string, unknown>): Promise<unknown> {
  const vehicle = await resolveWorkflowVehicle(runtime, args);
  const steps = planDepartureSteps(vehicle, args);
  return withSnapshotWriteStatus(
    runtime,
    await runCompoundWorkflow(runtime, {
      workflow: "prepare_for_departure",
      vehicle,
      steps,
      args,
    }),
  );
}

export async function prepareDrive(runtime: Runtime, args: Record<string, unknown>): Promise<unknown> {
  const vehicle = await resolveWorkflowVehicle(runtime, args);
  const tripMiles = typeof args.trip_miles === "number" ? args.trip_miles : undefined;
  const readiness =
    tripMiles !== undefined
      ? await checkTripReadiness(runtime, {
          vin: vehicle.vin,
          trip_miles: tripMiles,
          round_trip: false,
        })
      : await loadSelectedView(runtime, vehicle.vin).then((view) => ({
          ready: !view.stale && Boolean(view.fields),
          battery_level: view.fields?.battery_level ?? null,
          rated_range_miles: view.fields?.rated_range_miles ?? null,
          stale: view.stale,
          blockers: view.stale ? ["stale_snapshot"] : [],
        }));
  const steps = planDepartureSteps(vehicle, args);
  const result = (await runCompoundWorkflow(runtime, {
    workflow: "prepare_drive",
    vehicle,
    steps,
    args,
  })) as Record<string, unknown>;
  return withSnapshotWriteStatus(runtime, { ...result, readiness, woke_vehicle: false });
}

const CHARGING_HISTORY_PAGE_SIZE = 50;
/** One session longer than 31 days is treated as a bad timestamp span, not a real charge. */
export const CHARGING_SESSION_MAX_MINUTES = 31 * 24 * 60;
const CHARGING_HISTORY_MAX_PAGES = 20;

export function withChargingPageFlags(
  filtered: unknown,
  raw: unknown,
  request: { pageNo?: number; pageSize?: number; limit?: number; offset?: number } = {},
): unknown {
  const flags = chargingPageFlags(raw, request);
  if (filtered && typeof filtered === "object" && !Array.isArray(filtered)) {
    return { ...(filtered as Record<string, unknown>), ...flags };
  }
  return { response: filtered, ...flags };
}

export async function getChargingSummary(
  runtime: Runtime,
  args: { vin?: string; vehicle?: string; start_time?: string; end_time?: string },
): Promise<unknown> {
  const view = await loadSelectedView(runtime, args.vin ?? args.vehicle);
  const vehicleIds = vehicleIdToVin(await runtime.client.listVehicles());
  const rows: unknown[] = [];
  const seenSessions = new Set<string>();
  const seenKeptSessions = new Set<string>();
  let pagesFetched = 0;
  let unfilteredCount = 0;
  let observedPageSize = 0;
  let truncated = false;
  let totalResults: number | undefined;
  for (let pageNo = 1; pageNo <= CHARGING_HISTORY_MAX_PAGES; pageNo += 1) {
    const raw = await runtime.client.fleetGet("/api/1/dx/charging/history", {
      vin: view.vehicle.vin,
      startTime: args.start_time,
      endTime: args.end_time,
      pageNo,
      pageSize: CHARGING_HISTORY_PAGE_SIZE,
    });
    const history = await runtime.client.restrictToAllowedVehicles(raw, "charging");
    pagesFetched += 1;
    const rawRows = chargingHistoryRows(raw);
    const meta = chargingHistoryMeta(raw);
    if (meta.total !== undefined) {
      totalResults = meta.total;
    }
    if (rawRows.length === 0) {
      break;
    }
    const freshRows = takeUnseenChargingRows(rawRows, seenSessions, view.vehicle.vin, vehicleIds);
    if (freshRows.length === 0) {
      truncated = totalResults !== undefined && unfilteredCount < totalResults;
      break;
    }
    unfilteredCount += freshRows.length;
    observedPageSize = Math.max(observedPageSize, rawRows.length);
    rows.push(
      ...takeUnseenChargingRows(
        filterChargingRowsForVin(chargingHistoryRows(history), view.vehicle.vin, vehicleIds),
        seenKeptSessions,
        view.vehicle.vin,
        vehicleIds,
      ),
    );
    if (
      chargingHistoryPageComplete(
        raw,
        rawRows.length,
        unfilteredCount,
        observedPageSize || CHARGING_HISTORY_PAGE_SIZE,
        CHARGING_HISTORY_PAGE_SIZE,
      )
    ) {
      break;
    }
    if (pageNo === CHARGING_HISTORY_MAX_PAGES) {
      truncated = totalResults === undefined || unfilteredCount < totalResults;
    }
  }
  if (totalResults !== undefined && unfilteredCount < totalResults) {
    truncated = true;
  }
  let totalKwh = 0;
  let billedMinutes = 0;
  let chargingMinutes: number | null = null;
  let chargingMinutesMissing = 0;
  let chargingMinutesCapped = 0;
  const billedByCurrency = new Map<string, number>();
  const netByCurrency = new Map<string, number>();
  const refundedByCurrency = new Map<string, number>();
  for (const row of rows) {
    const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const kwh = chargingRowEnergyKwh(record);
    if (kwh !== null) {
      totalKwh += kwh;
    }
    billedMinutes += chargingRowBilledMinutes(record);
    const duration = chargingRowDuration(record);
    if (duration.minutes !== null) {
      chargingMinutes = (chargingMinutes ?? 0) + duration.minutes;
      if (duration.capped) {
        chargingMinutesCapped += 1;
      }
    } else {
      chargingMinutesMissing += 1;
    }
    const sessionRefunded = chargingStatusRefunded(record);
    for (const fee of chargingRowFees(record)) {
      if (sessionRefunded || fee.refunded) {
        refundedByCurrency.set(fee.currency, (refundedByCurrency.get(fee.currency) ?? 0) + fee.amount);
        continue;
      }
      billedByCurrency.set(fee.currency, (billedByCurrency.get(fee.currency) ?? 0) + fee.amount);
      if (fee.net !== null) {
        netByCurrency.set(fee.currency, (netByCurrency.get(fee.currency) ?? 0) + fee.net);
      }
    }
  }
  const mixed = billedByCurrency.size > 1;
  const singleCurrency = !mixed && billedByCurrency.size === 1 ? [...billedByCurrency.keys()][0] : undefined;
  const allFeesRefunded = billedByCurrency.size === 0 && refundedByCurrency.size > 0;
  const billed =
    singleCurrency !== undefined
      ? roundCurrency(billedByCurrency.get(singleCurrency) ?? 0, singleCurrency)
      : allFeesRefunded
        ? 0
        : null;
  const refundedMixed = refundedByCurrency.size > 1;
  const refundedCurrency =
    !refundedMixed && refundedByCurrency.size === 1 ? [...refundedByCurrency.keys()][0] : undefined;
  const refunded =
    refundedCurrency !== undefined
      ? roundCurrency(refundedByCurrency.get(refundedCurrency) ?? 0, refundedCurrency)
      : refundedByCurrency.size === 0
        ? 0
        : null;
  const fields = view.fields;
  const allowlisted = hasVehicleAllowlist() || Boolean(runtime.config.allowedVins?.length);
  return withSnapshotWriteStatus(runtime, {
    vin: view.vehicle.vin,
    display_name: view.vehicle.display_name,
    session_count: rows.length,
    total_kwh: round1(totalKwh),
    billed_minutes: billedMinutes,
    charging_minutes: chargingMinutes,
    charging_minutes_partial: chargingMinutes !== null && chargingMinutesMissing > 0,
    charging_minutes_missing: chargingMinutesMissing,
    charging_minutes_capped: chargingMinutesCapped,
    charging_minutes_cap: CHARGING_SESSION_MAX_MINUTES,
    billed_cost: billed,
    estimated_cost: billed,
    refunded_cost: refunded,
    currency: singleCurrency && singleCurrency.length > 0 ? singleCurrency : null,
    billed_by_currency: billedByCurrency.size > 0 ? currencyTotals(billedByCurrency) : null,
    net_by_currency: netByCurrency.size > 0 ? currencyTotals(netByCurrency) : null,
    refunded_by_currency: refundedByCurrency.size > 0 ? currencyTotals(refundedByCurrency) : null,
    pages_fetched: pagesFetched,
    total_results: allowlisted ? rows.length : (totalResults ?? null),
    truncated,
    battery_level: fields?.battery_level ?? null,
    charging_state: fields?.charging_state ?? null,
    charge_limit_soc: fields?.charge_limit_soc ?? null,
    minutes_to_limit: fields?.minutes_to_full_charge ?? null,
    plugged_in: fields?.plugged_in ?? null,
    snapshot_age_seconds: view.snapshot_age_seconds,
    stale: view.stale,
    woke_vehicle: false,
    live_vehicle_data: false,
  });
}

export async function secureVehicle(runtime: Runtime, args: Record<string, unknown>): Promise<unknown> {
  const vehicle = await resolveWorkflowVehicle(runtime, args);
  const steps = planSecureSteps(vehicle, args);
  return withSnapshotWriteStatus(
    runtime,
    await runCompoundWorkflow(runtime, {
      workflow: "secure_vehicle",
      vehicle,
      steps,
      args,
    }),
  );
}

export function planDepartureSteps(vehicle: VehicleSummary, args: Record<string, unknown>): PlannedStep[] {
  const steps: PlannedStep[] = [];
  const wakeIfAsleep = args.wake_if_asleep === true;
  if (wakeIfAsleep && vehicle.state !== "online") {
    steps.push({ name: "wake_up", args: {} });
  }
  const climate = args.precondition_climate === true || args.seat_heater_level !== undefined;
  if (climate) {
    steps.push({ name: "auto_conditioning_start", args: {} });
  }
  const tempC = resolveTargetTempC(args);
  if (tempC !== undefined) {
    steps.push({ name: "set_temps", args: { driver_temp: tempC, passenger_temp: tempC } });
  }
  if (typeof args.seat_heater_level === "number") {
    steps.push({
      name: "remote_seat_heater_request",
      args: { seat_position: 0, level: args.seat_heater_level },
    });
  }
  const destination = args.destination;
  if (typeof destination === "string" && destination.trim()) {
    steps.push({ name: "navigation_request", args: { destination: destination.trim() } });
  } else if (destination && typeof destination === "object" && !Array.isArray(destination)) {
    const point = destination as { lat?: unknown; lon?: unknown };
    if (typeof point.lat === "number" && typeof point.lon === "number") {
      steps.push({ name: "navigation_gps_request", args: { lat: point.lat, lon: point.lon } });
    } else {
      throw new AppError("invalid_destination", "destination must be an address string or { lat, lon }.");
    }
  }
  return steps;
}

export function planSecureSteps(vehicle: VehicleSummary, args: Record<string, unknown>): PlannedStep[] {
  const steps: PlannedStep[] = [];
  if (args.wake_if_asleep === true && vehicle.state !== "online") {
    steps.push({ name: "wake_up", args: {} });
  }
  steps.push({ name: "door_lock", args: {} });
  if (args.close_windows !== false) {
    const windowArgs: Record<string, unknown> = { command: "close" };
    if (typeof args.lat === "number" && typeof args.lon === "number") {
      windowArgs.lat = args.lat;
      windowArgs.lon = args.lon;
    }
    steps.push({ name: "window_control", args: windowArgs });
  }
  if (args.enable_sentry === true) {
    steps.push({ name: "set_sentry_mode", args: { on: true } });
  }
  return steps;
}

export function preflightWorkflowSteps(
  runtime: Runtime,
  workflow: string,
  steps: PlannedStep[],
  confirm: boolean | undefined,
): { ok: true } | { ok: false; command: string; code: string; message: string } {
  const safety = effectiveSafety(runtime.config);
  try {
    assertSafeToExecute(safety, workflow, "command", confirm);
  } catch (error) {
    return denial(workflow, error);
  }
  for (const step of steps) {
    try {
      assertSafeToExecute(safety, step.name, safetyLevelFor(step.name, "write", step.args), confirm);
    } catch (error) {
      return denial(step.name, error);
    }
  }
  return { ok: true };
}

async function runCompoundWorkflow(
  runtime: Runtime,
  input: {
    workflow: string;
    vehicle: VehicleSummary;
    steps: PlannedStep[];
    args: Record<string, unknown>;
  },
): Promise<unknown> {
  const dryRun = input.args.dry_run === true;
  const confirm = typeof input.args.confirm === "boolean" ? input.args.confirm : undefined;
  const preflightConfirm = dryRun ? true : confirm;
  const verdict = preflightWorkflowSteps(runtime, input.workflow, input.steps, preflightConfirm);
  if (!verdict.ok) {
    await runtime.audit.record({
      tool: input.workflow,
      vin: input.vehicle.vin,
      outcome: "blocked",
      error_code: verdict.code,
    });
    return {
      ok: false,
      aborted: true,
      executed: [],
      blocked_command: verdict.command,
      error: verdict.code,
      message: verdict.message,
      planned_steps: input.steps,
      dry_run: dryRun,
      atomic: "preflight",
      note: ATOMIC_NOTE,
    };
  }

  if (input.vehicle.state !== "online" && input.args.wake_if_asleep !== true) {
    return {
      ok: false,
      aborted: true,
      executed: [],
      error: "vehicle_asleep",
      message: "Vehicle is not online. Set wake_if_asleep: true to include wake_up, or wait until the car is online.",
      planned_steps: input.steps,
      dry_run: dryRun,
      atomic: "preflight",
      note: ATOMIC_NOTE,
    };
  }

  if (dryRun) {
    const windowNote = windowCloseSkipNote(runtime, input.vehicle, input.steps);
    return {
      ok: true,
      dry_run: true,
      executed: [],
      planned_steps: input.steps,
      preflight: "allowed",
      vin: input.vehicle.vin,
      atomic: "preflight",
      note: ATOMIC_NOTE,
      ...(windowNote ? { window_close_note: windowNote } : {}),
    };
  }

  const executed: StepResult[] = [];
  const notes: string[] = [];
  for (const step of input.steps) {
    try {
      const prepared = withWindowCoordinates(runtime, input.vehicle, step);
      if (prepared.skip) {
        executed.push({
          name: step.name,
          ok: true,
          skipped: true,
          note: prepared.note,
        });
        notes.push(prepared.note);
        continue;
      }
      const result = await executeStep(runtime, input.vehicle.vin, prepared.step);
      executed.push({ name: step.name, ok: true, result });
    } catch (error) {
      const appError = error instanceof AppError ? error : new AppError("command_failed", error instanceof Error ? error.message : String(error));
      executed.push({ name: step.name, ok: false, error: { code: appError.code, message: appError.message } });
      await runtime.audit.record({
        tool: input.workflow,
        vin: input.vehicle.vin,
        outcome: "error",
        error_code: appError.code,
      });
      return {
        ok: false,
        aborted: true,
        executed,
        failed_step: step.name,
        remaining_steps: input.steps.slice(executed.length).map((item) => item.name),
        planned_steps: input.steps,
        atomic: "preflight",
        retried: false,
        note: ATOMIC_NOTE,
      };
    }
  }

  await runtime.audit.record({
    tool: input.workflow,
    vin: input.vehicle.vin,
    outcome: "ok",
  });
  return {
    ok: true,
    executed,
    planned_steps: input.steps,
    vin: input.vehicle.vin,
    atomic: "preflight",
    retried: false,
    note: ATOMIC_NOTE,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

function chargingHistoryRows(page: unknown): unknown[] {
  if (!page || typeof page !== "object") {
    return [];
  }
  const record = page as Record<string, unknown>;
  if (Array.isArray(record.response)) {
    return record.response;
  }
  if (record.response && typeof record.response === "object" && !Array.isArray(record.response)) {
    const nested = record.response as Record<string, unknown>;
    if (Array.isArray(nested.data)) {
      return nested.data;
    }
  }
  return Array.isArray(record.data) ? record.data : [];
}

function chargingHistoryPageComplete(
  page: unknown,
  pageRowCount: number,
  collected: number,
  observedPageSize: number,
  requestedPageSize: number,
): boolean {
  if (pageRowCount === 0) {
    return true;
  }
  const meta = chargingHistoryMeta(page);
  if (meta.total !== undefined && collected >= meta.total) {
    return true;
  }
  if (meta.hasMore === false) {
    return true;
  }
  if (meta.total !== undefined && collected < meta.total) {
    return false;
  }
  return pageRowCount < requestedPageSize || pageRowCount < observedPageSize;
}

function takeUnseenChargingRows(
  rows: unknown[],
  seen: Set<string>,
  selectedVin: string,
  vehicleIds: Map<string, string>,
): unknown[] {
  const fresh: unknown[] = [];
  for (const row of rows) {
    const key = chargingSessionKey(row, selectedVin, vehicleIds);
    if (key && seen.has(key)) {
      continue;
    }
    if (key) {
      seen.add(key);
    }
    fresh.push(row);
  }
  return fresh;
}

function chargingSessionKey(
  row: unknown,
  selectedVin: string,
  vehicleIds: Map<string, string>,
): string | undefined {
  if (!row || typeof row !== "object") {
    return undefined;
  }
  const record = row as Record<string, unknown>;
  const vin = chargingRowVin(record, selectedVin, vehicleIds);
  const sessionId = record.sessionId ?? record.session_id ?? record.chargeSessionId ?? record.charge_session_id;
  if (typeof sessionId === "number" && Number.isFinite(sessionId)) {
    return `${vin}|id:${sessionId}`;
  }
  if (typeof sessionId === "string" && sessionId.trim()) {
    return `${vin}|id:${sessionId.trim()}`;
  }
  return undefined;
}

function chargingRowVin(
  record: Record<string, unknown>,
  selectedVin: string,
  vehicleIds: Map<string, string>,
): string {
  if (typeof record.vin === "string" && record.vin.trim()) {
    return record.vin.trim().toUpperCase();
  }
  const ids = chargingRecordVehicleIds(record);
  for (const id of ids) {
    const mapped = vehicleIds.get(id);
    if (mapped) {
      return mapped;
    }
  }
  if (ids.length > 0) {
    return "";
  }
  return selectedVin.trim().toUpperCase();
}

function chargingRecordVehicleIds(record: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    const lowered = key.toLowerCase().replace(/_/g, "");
    if (lowered !== "vehicleid" && lowered !== "vehicleids") {
      continue;
    }
    ids.push(...vehicleIdsFromValue(value));
  }
  return ids;
}

function vehicleIdsFromValue(value: unknown): string[] {
  if (typeof value === "string" || typeof value === "number") {
    const normalized = String(value).trim();
    return normalized ? [normalized] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => vehicleIdsFromValue(item));
  }
  return [];
}

function vehicleIdToVin(vehicles: VehicleSummary[]): Map<string, string> {
  const mapped = new Map<string, string>();
  for (const vehicle of vehicles) {
    const vin = vehicle.vin.trim().toUpperCase();
    if (!vin) {
      continue;
    }
    if (vehicle.id) {
      mapped.set(vehicle.id, vin);
    }
    if (vehicle.vehicle_id) {
      mapped.set(vehicle.vehicle_id, vin);
    }
  }
  return mapped;
}

function filterChargingRowsForVin(
  rows: unknown[],
  vin: string,
  vehicleIds: Map<string, string>,
): unknown[] {
  const wanted = vin.trim().toUpperCase();
  return rows.filter((row) => {
    if (!row || typeof row !== "object") {
      return false;
    }
    return chargingRowVin(row as Record<string, unknown>, wanted, vehicleIds) === wanted;
  });
}

function chargingPageFlags(
  raw: unknown,
  request: { pageNo?: number; pageSize?: number; limit?: number; offset?: number },
): { has_more: boolean; truncated: boolean } {
  const rows = chargingPageRows(raw);
  const meta = chargingPageMeta(raw);
  const historyPaged = request.offset === undefined && request.limit === undefined;
  const pageSize = historyPaged
    ? (request.pageSize ?? CHARGING_HISTORY_PAGE_SIZE)
    : (request.pageSize ?? request.limit);
  const pageNo = request.pageNo ?? 1;
  const offset = historyPaged ? (pageNo - 1) * (pageSize ?? CHARGING_HISTORY_PAGE_SIZE) : (request.offset ?? 0);
  let more = false;
  if (meta.hasMore === true) {
    more = true;
  } else if (meta.hasMore === false) {
    more = false;
  } else if (meta.total !== undefined) {
    more = offset + rows.length < meta.total;
  } else if (pageSize !== undefined) {
    more = rows.length >= pageSize;
  } else {
    more = rows.length >= CHARGING_HISTORY_PAGE_SIZE;
  }
  return { has_more: more, truncated: more };
}

function chargingPageRows(page: unknown): unknown[] {
  const rows = chargingHistoryRows(page);
  if (rows.length > 0 || !page || typeof page !== "object") {
    return rows;
  }
  const record = page as Record<string, unknown>;
  for (const key of ["sessions", "history", "results"]) {
    if (Array.isArray(record[key])) {
      return record[key] as unknown[];
    }
  }
  if (record.response && typeof record.response === "object" && !Array.isArray(record.response)) {
    const nested = record.response as Record<string, unknown>;
    for (const key of ["sessions", "history", "results"]) {
      if (Array.isArray(nested[key])) {
        return nested[key] as unknown[];
      }
    }
  }
  return rows;
}

function chargingPageMeta(page: unknown): { total?: number; hasMore?: boolean } {
  if (!page || typeof page !== "object") {
    return {};
  }
  const record = page as Record<string, unknown>;
  const nested =
    record.response && typeof record.response === "object" && !Array.isArray(record.response)
      ? (record.response as Record<string, unknown>)
      : record;
  const total = chargingTotalField(
    nested.totalResults ?? nested.total_results ?? nested.total ?? record.totalResults ?? record.total_results,
  );
  const hasMoreRaw =
    nested.hasMoreData ?? nested.has_more_data ?? nested.hasMore ?? nested.has_more ?? record.hasMoreData ?? record.hasMore;
  return {
    ...(total !== null ? { total } : {}),
    ...(typeof hasMoreRaw === "boolean" ? { hasMore: hasMoreRaw } : {}),
  };
}

function chargingHistoryMeta(page: unknown): { total?: number; hasMore?: boolean } {
  if (!page || typeof page !== "object") {
    return {};
  }
  const record = page as Record<string, unknown>;
  const nested =
    record.response && typeof record.response === "object" && !Array.isArray(record.response)
      ? (record.response as Record<string, unknown>)
      : record;
  const total = numberField(nested.totalResults ?? nested.total_results ?? nested.total ?? record.totalResults);
  const hasMoreRaw = nested.hasMoreData ?? nested.has_more_data ?? record.hasMoreData;
  return {
    ...(total !== null ? { total } : {}),
    ...(typeof hasMoreRaw === "boolean" ? { hasMore: hasMoreRaw } : {}),
  };
}

function chargingRowEnergyKwh(record: Record<string, unknown>): number | null {
  const fromFees = chargingFeeEnergyKwh(record);
  if (fromFees !== null) {
    return fromFees;
  }
  const packaged = chargingPackageEnergy(record);
  if (packaged !== null) {
    return packaged;
  }
  return numberField(record.energy_used ?? record.energyUsed ?? record.kwh);
}

function chargingPackageEnergy(record: Record<string, unknown>): number | null {
  const pack = record.chargingPackage ?? record.charging_package;
  if (!pack || typeof pack !== "object" || Array.isArray(pack)) {
    return null;
  }
  const nested = pack as Record<string, unknown>;
  return numberField(nested.energyApplied ?? nested.energy_applied);
}

function chargingFeeEnergyKwh(record: Record<string, unknown>): number | null {
  const fees = record.fees;
  if (!Array.isArray(fees)) {
    return null;
  }
  let total = 0;
  let seen = false;
  for (const fee of fees) {
    if (!fee || typeof fee !== "object") {
      continue;
    }
    const item = fee as Record<string, unknown>;
    if (!isChargingEnergyFee(item)) {
      continue;
    }
    const usage = chargingFeeUsageKwh(item);
    if (usage !== null) {
      total += usage;
      seen = true;
    }
  }
  return seen ? total : null;
}

function chargingFeeUsageKwh(fee: Record<string, unknown>): number | null {
  let total = 0;
  let seen = false;
  const base = numberField(fee.usageBase ?? fee.usage_base ?? fee.usage);
  if (base !== null) {
    total += base;
    seen = true;
  }
  if (chargingFeeEnergyTiered(fee)) {
    for (const tier of [1, 2, 3, 4] as const) {
      const value = numberField(fee[`usageTier${tier}`] ?? fee[`usage_tier${tier}`]);
      if (value !== null) {
        total += value;
        seen = true;
      }
    }
  }
  return seen ? total : null;
}

function chargingFeeEnergyTiered(fee: Record<string, unknown>): boolean {
  for (const tier of [1, 2, 3, 4] as const) {
    const rate = numberField(fee[`rateTier${tier}`] ?? fee[`rate_tier${tier}`]);
    if (rate !== null && rate > 0) {
      return true;
    }
  }
  return false;
}

function chargingRowBilledMinutes(record: Record<string, unknown>): number {
  const fees = record.fees;
  if (!Array.isArray(fees)) {
    return 0;
  }
  let minutes = 0;
  for (const fee of fees) {
    if (!fee || typeof fee !== "object") {
      continue;
    }
    const item = fee as Record<string, unknown>;
    if (!isChargingEnergyFee(item) || chargingFeeEnergyTiered(item)) {
      continue;
    }
    for (const tier of [1, 2, 3, 4] as const) {
      const value = numberField(item[`usageTier${tier}`] ?? item[`usage_tier${tier}`]);
      if (value !== null) {
        minutes += value;
      }
    }
  }
  return minutes;
}

function chargingRowDuration(record: Record<string, unknown>): { minutes: number | null; capped: boolean } {
  const start = chargingTimestampMs(record.chargeStartDateTime ?? record.charge_start_date_time);
  const stop = chargingTimestampMs(record.chargeStopDateTime ?? record.charge_stop_date_time);
  if (start === null || stop === null) {
    return { minutes: null, capped: false };
  }
  const minutes = (stop - start) / 60_000;
  if (!Number.isFinite(minutes) || minutes < 0) {
    return { minutes: null, capped: false };
  }
  if (minutes > CHARGING_SESSION_MAX_MINUTES) {
    return { minutes: CHARGING_SESSION_MAX_MINUTES, capped: true };
  }
  return { minutes, capped: false };
}

function chargingTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const trimmed = value.trim();
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const normalized = zoned
    ? trimmed
    : /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? `${trimmed}T00:00:00Z`
      : `${trimmed.replace(" ", "T")}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function chargingStatusRefunded(value: Record<string, unknown>): boolean {
  const status = stringField(value.status ?? value.sessionStatus ?? value.session_status ?? value.billingStatus);
  return status.toUpperCase() === "REFUNDED";
}

function chargingTotalField(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isChargingEnergyFee(fee: Record<string, unknown>): boolean {
  return stringField(fee.uom ?? fee.unit ?? fee.unitOfMeasure).toLowerCase() === "kwh";
}

function chargingRowFees(
  record: Record<string, unknown>,
): Array<{ amount: number; currency: string; net: number | null; refunded: boolean }> {
  const fees = record.fees;
  if (Array.isArray(fees)) {
    const collected: Array<{ amount: number; currency: string; net: number | null; refunded: boolean }> = [];
    for (const fee of fees) {
      if (!fee || typeof fee !== "object") {
        continue;
      }
      const item = fee as Record<string, unknown>;
      const due = numberField(
        item.totalDue ?? item.total_due ?? item.amountDue ?? item.amount_due ?? item.amount,
      );
      if (due !== null) {
        collected.push({
          amount: due,
          currency: stringField(item.currencyCode ?? item.currency_code ?? item.currency),
          net: numberField(item.netDue ?? item.net_due),
          refunded: chargingStatusRefunded(item),
        });
      }
    }
    return collected;
  }
  const fallback = numberField(record.cost ?? record.total_due ?? record.totalDue ?? record.billed_cost);
  if (fallback === null) {
    return [];
  }
  return [{
    amount: fallback,
    currency: stringField(record.currencyCode ?? record.currency_code ?? record.currency),
    net: null,
    refunded: chargingStatusRefunded(record),
  }];
}

function currencyTotals(totals: Map<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [currency, amount] of totals) {
    result[currency || "unknown"] = roundCurrency(amount, currency);
  }
  return result;
}

function roundCurrency(amount: number, currency: string): number {
  const digits = currencyFractionDigits(currency);
  const factor = 10 ** digits;
  return Math.round(amount * factor) / factor;
}

function currencyFractionDigits(currency: string): number {
  const code = currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    return 2;
  }
  try {
    const digits = new Intl.NumberFormat("en-US", { style: "currency", currency: code }).resolvedOptions()
      .maximumFractionDigits;
    return typeof digits === "number" ? digits : 2;
  } catch {
    return 2;
  }
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function executeStep(runtime: Runtime, vin: string, step: PlannedStep): Promise<unknown> {
  const command = COMMANDS.find((item) => item.name === step.name);
  if (!command) {
    throw new AppError("unknown_command", `No command named '${step.name}'.`);
  }
  await runtime.client.assertVinAllowed(vin);
  if (step.name === "wake_up") {
    const result = await runtime.client.wakeUp(vin);
    await waitUntilVehicleOnline(runtime, vin, result);
    return result;
  }
  return runtime.client.sendCommand(vin, command.apiCommand, command.toBody(step.args), { restOnly: command.restOnly });
}

const WAKE_WAIT_INTERVAL_MS = 250;
const WAKE_WAIT_DEADLINE_MS = 12_000;

export async function waitUntilVehicleOnline(
  runtime: Runtime,
  vin: string,
  wakeResult?: unknown,
  options: { intervalMs?: number; deadlineMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const intervalMs = options.intervalMs ?? WAKE_WAIT_INTERVAL_MS;
  const deadlineMs = options.deadlineMs ?? runtime.config.wakeWaitDeadlineMs ?? WAKE_WAIT_DEADLINE_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  if (vehicleStateFromPayload(wakeResult) === "online") {
    runtime.client.updateVehicleState(vin, "online");
    return;
  }
  const deadline = Date.now() + deadlineMs;
  let waitMs = intervalMs;
  while (Date.now() < deadline) {
    const vehicles = await runtime.client.listVehicles({ fresh: true });
    const match = vehicles.find((vehicle) => vehicle.vin.toUpperCase() === vin.toUpperCase());
    if (match?.state === "online") {
      runtime.client.updateVehicleState(vin, "online");
      return;
    }
    await sleep(Math.min(waitMs, Math.max(0, deadline - Date.now())));
    waitMs = Math.min(waitMs * 2, 2_000);
  }
  throw new AppError("vehicle_offline", "The vehicle did not come online before the wake-wait deadline.");
}

async function resolveWorkflowVehicle(runtime: Runtime, args: Record<string, unknown>): Promise<VehicleSummary> {
  const selector =
    typeof args.vin === "string" ? args.vin : typeof args.vehicle === "string" ? args.vehicle : undefined;
  // The wake_up step is planned from this state, so it must not come from the cache.
  const vehicle = await runtime.client.resolveVehicle(selector, { fresh: args.wake_if_asleep === true });
  await runtime.client.assertVinAllowed(vehicle.vin);
  return vehicle;
}

async function loadSelectedView(runtime: Runtime, selector: string | undefined): Promise<CachedVehicleView> {
  const vehicle = await runtime.client.resolveVehicle(selector);
  await runtime.client.assertVinAllowed(vehicle.vin);
  return loadCachedView(runtime, vehicle);
}

const WINDOW_CLOSE_LOCATION_NOTE =
  "Skipped window close because lat/lon were omitted and no fresh cached location is available. Pass lat/lon, or refresh a cached location, to close windows. secure_vehicle does not make a live location_data read.";

function withWindowCoordinates(
  runtime: Runtime,
  vehicle: VehicleSummary,
  step: PlannedStep,
): { skip: false; step: PlannedStep } | { skip: true; note: string } {
  if (step.name !== "window_control" || step.args.command !== "close") {
    return { skip: false, step };
  }
  if (typeof step.args.lat === "number" && typeof step.args.lon === "number") {
    return { skip: false, step };
  }
  const cached = cachedCoordinates(runtime, vehicle.vin);
  if (cached) {
    return { skip: false, step: { name: step.name, args: { ...step.args, lat: cached.lat, lon: cached.lon } } };
  }
  return { skip: true, note: WINDOW_CLOSE_LOCATION_NOTE };
}

function windowCloseSkipNote(runtime: Runtime, vehicle: VehicleSummary, steps: PlannedStep[]): string | undefined {
  const windowStep = steps.find((step) => step.name === "window_control" && step.args.command === "close");
  if (!windowStep) {
    return undefined;
  }
  const prepared = withWindowCoordinates(runtime, vehicle, windowStep);
  return prepared.skip ? prepared.note : undefined;
}

function cachedCoordinates(runtime: Runtime, vin: string): { lat: number; lon: number } | null {
  const snapshot = runtime.snapshots.serve(vin, runtime.config);
  if (!snapshot || snapshot.error || !snapshotDataIsFresh(snapshot, runtime.config, new Date())) {
    return null;
  }
  return coordinatesFromUnknown(snapshot.vehicle_state) ?? coordinatesFromUnknown(snapshot);
}

function coordinatesFromUnknown(value: unknown): { lat: number; lon: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const lat = numberCoord(record.latitude ?? record.lat);
  const lon = numberCoord(record.longitude ?? record.lon);
  if (lat === null || lon === null) {
    const drive = record.drive_state;
    return drive ? coordinatesFromUnknown(drive) : null;
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return null;
  }
  return { lat, lon };
}

function numberCoord(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function loadCachedView(runtime: Runtime, vehicle: VehicleSummary): Promise<CachedVehicleView> {
  try {
    const snapshot = await ensureFreshSnapshot(runtime, vehicle, { allowLive: false });
    const now = new Date();
    const ageSeconds = snapshotAgeSeconds(snapshot.fetched_at, snapshot.block_timestamps, now);
    const stale =
      !snapshotDataIsFresh(snapshot, runtime.config, now) ||
      (ageSeconds !== null && ageSeconds * 1000 > runtime.config.freshMaxAgeMs);
    return {
      vehicle,
      snapshot,
      fields: extractCachedFields(snapshot),
      snapshot_age_seconds: ageSeconds,
      cache_error: snapshot.error,
      stale,
    };
  } catch (error) {
    const appError = error instanceof AppError ? error : new AppError("cached_data_missing", error instanceof Error ? error.message : String(error));
    return {
      vehicle,
      snapshot: null,
      fields: null,
      snapshot_age_seconds: null,
      cache_error: { code: appError.code, message: appError.message },
      stale: true,
    };
  }
}

function summarizeVehicle(view: CachedVehicleView): Record<string, unknown> {
  const fields = view.fields;
  return {
    vin: view.vehicle.vin,
    display_name: view.vehicle.display_name,
    state: view.vehicle.state,
    battery_level: fields?.battery_level ?? null,
    battery_level_percent: fields?.battery_level ?? null,
    rated_range_miles: fields?.rated_range_miles ?? null,
    rated_range_km: fields?.rated_range_miles == null ? null : Math.round(fields.rated_range_miles * 1.609344 * 10) / 10,
    charging_state: fields?.charging_state ?? null,
    charge_limit_soc: fields?.charge_limit_soc ?? null,
    plugged_in: fields?.plugged_in ?? null,
    locked: fields?.locked ?? null,
    sentry_mode: fields?.sentry_mode ?? null,
    climate_on: fields?.climate_on ?? null,
    inside_temp_f: fields?.inside_temp_f ?? null,
    inside_temp_c: fields?.inside_temp_c ?? null,
    software_version: fields?.software_version ?? null,
    odometer_miles: fields?.odometer_miles ?? null,
    odometer_km: fields?.odometer_miles == null ? null : Math.round(fields.odometer_miles * 1.609344 * 10) / 10,
    snapshot_age_seconds: view.snapshot_age_seconds,
    stale: view.stale,
    cache_error: view.cache_error,
    missing_fields: fields?.missing_fields ?? ["cached_snapshot"],
  };
}

function overnightVehicle(view: CachedVehicleView): {
  vin: string;
  display_name: string;
  ready: boolean;
  issues: string[];
  recommended_actions: string[];
  sentry_mode?: boolean | null;
  snapshot_age_seconds?: number | null;
  stale?: boolean;
} {
  const issues: string[] = [];
  const recommended: string[] = [];
  collectCacheBlockers(view, issues);
  const fields = view.fields;
  if (!fields) {
    recommended.push("Refresh cached vehicle data. Do not treat this vehicle as secure.");
    return {
      vin: view.vehicle.vin,
      display_name: view.vehicle.display_name,
      ready: false,
      issues,
      recommended_actions: recommended,
      sentry_mode: null,
      snapshot_age_seconds: view.snapshot_age_seconds,
      stale: view.stale,
    };
  }
  if (fields.locked !== true) {
    issues.push(fields.locked === false ? "unlocked" : "lock_state_unknown");
    recommended.push("Lock the vehicle after confirming nobody is inside.");
  }
  if (fields.doors_open.length > 0) {
    issues.push(`doors_open:${fields.doors_open.join(",")}`);
    recommended.push("Close all doors.");
  } else if (fields.missing_fields.includes("locked") && view.snapshot?.vehicle_state == null) {
    issues.push("door_state_unknown");
  }
  if (fields.windows_open.length > 0) {
    issues.push(`windows_open:${fields.windows_open.join(",")}`);
    recommended.push("Close windows.");
  }
  if (fields.trunk_open === true) {
    issues.push("trunk_open");
    recommended.push("Close the trunk.");
  }
  if (fields.frunk_open === true) {
    issues.push("frunk_open");
    recommended.push("Close the frunk.");
  }
  if (fields.sentry_mode !== true) {
    recommended.push(
      fields.sentry_mode === false
        ? "Sentry Mode is off. Enable it if the vehicle should be watched overnight."
        : "Sentry Mode status is unknown from cache.",
    );
  }
  if (fields.plugged_in !== true) {
    issues.push(fields.plugged_in === false ? "unplugged" : "plug_state_unknown");
    recommended.push("Plug in if the vehicle should charge overnight.");
  }
  if (
    fields.battery_level !== null &&
    fields.charge_limit_soc !== null &&
    fields.battery_level < fields.charge_limit_soc &&
    fields.charging_state?.toLowerCase() !== "charging" &&
    fields.charging_state?.toLowerCase() !== "complete"
  ) {
    issues.push("below_charge_limit_not_charging");
    recommended.push("Start charging or confirm the scheduled charge window.");
  }
  if (fields.battery_level === null || fields.charge_limit_soc === null) {
    issues.push("charge_state_incomplete");
  }
  return {
    vin: view.vehicle.vin,
    display_name: view.vehicle.display_name,
    ready: issues.length === 0,
    issues,
    recommended_actions: recommended,
    sentry_mode: fields.sentry_mode,
    snapshot_age_seconds: view.snapshot_age_seconds,
    stale: view.stale,
  };
}

function collectCacheBlockers(view: CachedVehicleView, blockers: string[]): void {
  if (view.cache_error) {
    blockers.push(`cache_unavailable:${view.cache_error.code}`);
  }
  if (!view.fields) {
    blockers.push("cached_fields_missing");
    return;
  }
  if (view.stale) {
    blockers.push("stale_snapshot");
  }
  for (const field of view.fields.missing_fields) {
    blockers.push(`missing_${field}`);
  }
}

function usageSummary(day: UsageCounts, month: UsageCounts): Record<string, unknown> {
  return {
    today: { counts: day, estimated_usd: roundUsd(estimateUsageUsd(day)) },
    month: { counts: month, estimated_usd: roundUsd(estimateUsageUsd(month)) },
    prices_usd: FLEET_API_PRICES_USD,
  };
}

function resolveTargetTempC(args: Record<string, unknown>): number | undefined {
  const tempF = typeof args.target_temp_f === "number" ? args.target_temp_f : undefined;
  const tempC = typeof args.target_temp_c === "number" ? args.target_temp_c : undefined;
  if (tempF !== undefined && tempC !== undefined) {
    throw new AppError("invalid_temperature", "Pass target_temp_f or target_temp_c, not both.");
  }
  if (tempC !== undefined) {
    return tempC;
  }
  if (tempF !== undefined) {
    return fahrenheitToCelsius(tempF);
  }
  return undefined;
}

function resolveChargerKw(
  fields: CachedVehicleFields | null,
  override: number | undefined,
): { kw: number; notes: string[] } {
  if (override !== undefined) {
    return { kw: override, notes: ["Using caller-supplied charger_kw."] };
  }
  if (fields?.charging_state?.toLowerCase() === "charging" && fields.charger_power_kw && fields.charger_power_kw > 0) {
    return { kw: fields.charger_power_kw, notes: ["Using cached charger_power while charging."] };
  }
  return {
    kw: DEFAULT_AC_CHARGER_KW,
    notes: [
      `Default ${DEFAULT_AC_CHARGER_KW} kW AC is an estimate. Typical 32 A / 240 V charging is about ${TYPICAL_AC_CHARGER_KW} kW. Neither figure is a Tesla billing rate.`,
    ],
  };
}

function estimateChargeMinutes(
  fields: CachedVehicleFields | null,
  current: number | null,
  target: number | null,
): { minutes: number | null; notes: string[] } {
  if (current === null || target === null || target <= current) {
    return { minutes: current !== null && target !== null && target <= current ? 0 : null, notes: [] };
  }
  const charger = resolveChargerKw(fields, undefined);
  const fullRange =
    fields?.rated_range_miles !== null && current > 0 ? fields!.rated_range_miles! / (current / 100) : null;
  if (fullRange === null) {
    return { minutes: fields?.minutes_to_full_charge ?? null, notes: charger.notes };
  }
  const kwh = ((target - current) / 100) * fullRange * 0.3;
  return {
    minutes: Math.ceil((kwh / charger.kw) * 60),
    notes: [...charger.notes, "kWh uses an unconfirmed 0.3 kWh/mile conversion from rated range."],
  };
}

function denial(command: string, error: unknown): { ok: false; command: string; code: string; message: string } {
  if (error instanceof AppError) {
    return { ok: false, command, code: error.code, message: error.message };
  }
  return {
    ok: false,
    command,
    code: "command_blocked",
    message: error instanceof Error ? error.message : String(error),
  };
}

async function runTool(fn: () => Promise<unknown>) {
  try {
    return jsonResult(await fn());
  } catch (error) {
    return errorResult(error);
  }
}

async function runStructuredTool(fn: () => Promise<unknown>) {
  try {
    return structuredResult(await fn());
  } catch (error) {
    return errorResult(error);
  }
}

function withSnapshotWriteStatus(runtime: Runtime, payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const snapshot: SnapshotWriteStatus = runtime.snapshots.snapshotWriteStatus() ?? "written";
  return { ...(payload as Record<string, unknown>), snapshot };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

const ATOMIC_NOTE =
  "Atomic means pre-flight only. Every planned command is checked with assertSafeToExecute before any command runs. A later step can still fail at the car after earlier steps succeeded. The workflow stops on the first failure, reports which steps ran, and never auto-retries commands.";
