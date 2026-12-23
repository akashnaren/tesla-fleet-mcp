export interface CachedVehicleFields {
  battery_level: number | null;
  rated_range_miles: number | null;
  charging_state: string | null;
  charge_limit_soc: number | null;
  plugged_in: boolean | null;
  charger_power_kw: number | null;
  minutes_to_full_charge: number | null;
  locked: boolean | null;
  sentry_mode: boolean | null;
  climate_on: boolean | null;
  inside_temp_c: number | null;
  inside_temp_f: number | null;
  software_version: string | null;
  odometer_miles: number | null;
  doors_open: string[];
  windows_open: string[];
  trunk_open: boolean | null;
  frunk_open: boolean | null;
  tire_pressure_warning: boolean | null;
  software_update_active: boolean | null;
  missing_fields: string[];
}

const DOOR_FIELDS = [
  ["df", "driver_front"],
  ["dr", "driver_rear"],
  ["pf", "passenger_front"],
  ["pr", "passenger_rear"],
] as const;

const WINDOW_FIELDS = [
  ["fd_window", "driver_front"],
  ["fp_window", "passenger_front"],
  ["rd_window", "driver_rear"],
  ["rp_window", "passenger_rear"],
] as const;

const TIRE_WARNING_FIELDS = [
  "tpms_hard_warning_fl",
  "tpms_hard_warning_fr",
  "tpms_hard_warning_rl",
  "tpms_hard_warning_rr",
  "tpms_soft_warning_fl",
  "tpms_soft_warning_fr",
  "tpms_soft_warning_rl",
  "tpms_soft_warning_rr",
] as const;

export function extractCachedFields(snapshot: {
  charge_state: unknown;
  climate_state: unknown;
  vehicle_state: unknown;
}): CachedVehicleFields {
  const charge = asRecord(snapshot.charge_state);
  const climate = asRecord(snapshot.climate_state);
  const vehicle = asRecord(snapshot.vehicle_state);
  const missing: string[] = [];

  const batteryLevel = numberOrNull(charge?.battery_level);
  const ratedRange = numberOrNull(charge?.battery_range);
  const chargingState = stringOrNull(charge?.charging_state);
  const chargeLimit = numberOrNull(charge?.charge_limit_soc);
  const chargerPower = numberOrNull(charge?.charger_power);
  const minutesToFull = numberOrNull(charge?.minutes_to_full_charge);
  const locked = booleanOrNull(vehicle?.locked);
  const sentry = booleanOrNull(vehicle?.sentry_mode);
  const climateOn = booleanOrNull(climate?.is_climate_on);
  const insideTempC = numberOrNull(climate?.inside_temp);
  const software = stringOrNull(vehicle?.car_version);
  const odometer = numberOrNull(vehicle?.odometer);
  const pluggedIn = pluggedInFromCharge(charge, chargingState);

  if (batteryLevel === null) {
    missing.push("battery_level");
  }
  if (ratedRange === null) {
    missing.push("rated_range_miles");
  }
  if (chargingState === null) {
    missing.push("charging_state");
  }
  if (chargeLimit === null) {
    missing.push("charge_limit_soc");
  }
  if (pluggedIn === null) {
    missing.push("plugged_in");
  }
  if (locked === null) {
    missing.push("locked");
  }

  return {
    battery_level: batteryLevel,
    rated_range_miles: ratedRange,
    charging_state: chargingState,
    charge_limit_soc: chargeLimit,
    plugged_in: pluggedIn,
    charger_power_kw: chargerPower,
    minutes_to_full_charge: minutesToFull,
    locked,
    sentry_mode: sentry,
    climate_on: climateOn,
    inside_temp_c: insideTempC,
    inside_temp_f: insideTempC === null ? null : celsiusToFahrenheit(insideTempC),
    software_version: software,
    odometer_miles: odometer,
    doors_open: openNamedFlags(vehicle, DOOR_FIELDS),
    windows_open: openNamedFlags(vehicle, WINDOW_FIELDS),
    trunk_open: openFlag(vehicle?.rt),
    frunk_open: openFlag(vehicle?.ft),
    tire_pressure_warning: tireWarning(vehicle),
    software_update_active: softwareUpdateActive(vehicle),
    missing_fields: missing,
  };
}

export function snapshotAgeSeconds(
  fetchedAt: string,
  blockTimestamps: Record<string, number | null>,
  now: Date,
): number | null {
  const fetchedMs = Date.parse(fetchedAt);
  const ages: number[] = [];
  if (Number.isFinite(fetchedMs)) {
    ages.push(Math.max(0, (now.getTime() - fetchedMs) / 1000));
  }
  for (const timestamp of Object.values(blockTimestamps)) {
    const ms = teslaTimestampMs(timestamp);
    if (ms !== null) {
      ages.push(Math.max(0, (now.getTime() - ms) / 1000));
    }
  }
  if (ages.length === 0) {
    return null;
  }
  return Math.round(Math.max(...ages));
}

export function celsiusToFahrenheit(value: number): number {
  return Math.round((value * 9) / 5 + 32);
}

export function fahrenheitToCelsius(value: number): number {
  return Math.round((((value - 32) * 5) / 9) * 10) / 10;
}

function pluggedInFromCharge(
  charge: Record<string, unknown> | undefined,
  chargingState: string | null,
): boolean | null {
  if (chargingState) {
    const normalized = chargingState.toLowerCase();
    if (normalized === "disconnected") {
      return false;
    }
    if (
      normalized === "charging" ||
      normalized === "complete" ||
      normalized === "stopped" ||
      normalized === "starting" ||
      normalized === "nopower"
    ) {
      return true;
    }
  }
  const cable = charge?.conn_charge_cable;
  if (typeof cable === "string" && cable.trim()) {
    return cable.trim().toLowerCase() !== "<invalid>";
  }
  return chargingState === null ? null : chargingState.toLowerCase() !== "disconnected";
}

function openNamedFlags(
  record: Record<string, unknown> | undefined,
  fields: ReadonlyArray<readonly [string, string]>,
): string[] {
  if (!record) {
    return [];
  }
  const open: string[] = [];
  for (const [key, label] of fields) {
    if (openFlag(record[key]) === true) {
      open.push(label);
    }
  }
  return open;
}

function openFlag(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value !== 0;
  }
  return null;
}

function tireWarning(vehicle: Record<string, unknown> | undefined): boolean | null {
  if (!vehicle) {
    return null;
  }
  let seen = false;
  for (const field of TIRE_WARNING_FIELDS) {
    if (field in vehicle) {
      seen = true;
      if (vehicle[field] === true) {
        return true;
      }
    }
  }
  return seen ? false : null;
}

function softwareUpdateActive(vehicle: Record<string, unknown> | undefined): boolean | null {
  const update = asRecord(vehicle?.software_update);
  if (!update) {
    return vehicle ? false : null;
  }
  const status = stringOrNull(update.status)?.toLowerCase();
  if (!status) {
    return false;
  }
  return status !== "" && status !== "unavailable" && status !== "available";
}

function teslaTimestampMs(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value > 1_000_000_000_000 ? value : value * 1000;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}
