/** Fields a longevity config may ask each car to send. */
export const LONGEVITY_CONFIG_FIELDS = [
  "ModuleTempMin",
  "ModuleTempMax",
  "DiStatorTempF",
  "DiStatorTempR",
  "DiStatorTempREL",
  "DiStatorTempRER",
  "BrickVoltageMin",
  "BrickVoltageMax",
  "DetailedChargeState",
  "ChargingCableType",
  "FastChargerPresent",
  "Soc",
  "Odometer",
  "TpmsPressureFl",
  "TpmsPressureFr",
  "TpmsPressureRl",
  "TpmsPressureRr",
] as const;

/** Extra decoded fields kept when a payload already contains them. They are not added to the billed config. */
export const LONGEVITY_FIELDS = [
  ...LONGEVITY_CONFIG_FIELDS,
  "BatteryLevel",
  "EnergyRemaining",
  "Gear",
  "ChargeState",
] as const;

export type LongevityField = (typeof LONGEVITY_FIELDS)[number];

const FIELD_SET = new Set<string>(LONGEVITY_FIELDS);
const CONFIG_FIELD_SET = new Set<string>(LONGEVITY_CONFIG_FIELDS);

export interface LongevitySample {
  vin: string;
  recorded_at: string;
  fields: Partial<Record<LongevityField, number | string | boolean>>;
}

export interface LongevitySummary {
  vin: string;
  sample_count: number;
  latest: LongevitySample | null;
  brick_voltage_imbalance: number | null;
  phantom_drain_soc: number | null;
  phantom_drain_kwh: number | null;
  limits: {
    per_cell_voltage: false;
    per_brick_map: false;
    dedicated_phantom_drain_field: false;
    vehicle_data_equivalent: false;
  };
}

export function isLongevityConfigField(name: string): boolean {
  return CONFIG_FIELD_SET.has(name);
}

export function parseLongevityPayload(payload: Record<string, unknown>, vin: string, now: Date): LongevitySample | undefined {
  const raw = extractFieldMap(payload);
  const fields: LongevitySample["fields"] = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!FIELD_SET.has(key) || isInvalid(value)) {
      continue;
    }
    const parsed = scalar(value);
    if (parsed !== undefined) {
      fields[key as LongevityField] = parsed;
    }
  }
  if (Object.keys(fields).length === 0) {
    return undefined;
  }
  return { vin: vin.toUpperCase(), recorded_at: now.toISOString(), fields };
}

export function summarizeLongevity(vin: string, samples: LongevitySample[]): LongevitySummary {
  const latest = samples.at(-1) ?? null;
  const brickMax = numberField(latest?.fields.BrickVoltageMax);
  const brickMin = numberField(latest?.fields.BrickVoltageMin);
  const parked = parkedSocWindow(samples);
  return {
    vin: vin.toUpperCase(),
    sample_count: samples.length,
    latest,
    brick_voltage_imbalance: brickMax !== null && brickMin !== null ? brickMax - brickMin : null,
    phantom_drain_soc: parked?.socDrop ?? null,
    phantom_drain_kwh: parked?.kwhDrop ?? null,
    limits: {
      per_cell_voltage: false,
      per_brick_map: false,
      dedicated_phantom_drain_field: false,
      vehicle_data_equivalent: false,
    },
  };
}

function parkedSocWindow(samples: LongevitySample[]): { socDrop: number; kwhDrop: number | null } | undefined {
  const parked = samples.filter(isParkedNotCharging);
  if (parked.length < 2) {
    return undefined;
  }
  const first = parked[0]!;
  const last = parked[parked.length - 1]!;
  const startSoc = socOf(first);
  const endSoc = socOf(last);
  if (startSoc === null || endSoc === null) {
    return undefined;
  }
  const startOdo = numberField(first.fields.Odometer);
  const endOdo = numberField(last.fields.Odometer);
  if (startOdo !== null && endOdo !== null && endOdo > startOdo) {
    return undefined;
  }
  const startKwh = numberField(first.fields.EnergyRemaining);
  const endKwh = numberField(last.fields.EnergyRemaining);
  return {
    socDrop: Math.max(0, startSoc - endSoc),
    kwhDrop: startKwh !== null && endKwh !== null ? Math.max(0, startKwh - endKwh) : null,
  };
}

function isParkedNotCharging(sample: LongevitySample): boolean {
  const gear = sample.fields.Gear;
  const parkedGear = gear === undefined || gear === "ShiftStateP" || gear === "P" || gear === 0;
  const charge = String(sample.fields.DetailedChargeState ?? sample.fields.ChargeState ?? "");
  const charging = /charg/i.test(charge) && !/disconnect|stopped|complete|idle/i.test(charge);
  return parkedGear && !charging;
}

function socOf(sample: LongevitySample): number | null {
  return numberField(sample.fields.Soc) ?? numberField(sample.fields.BatteryLevel);
}

function extractFieldMap(payload: Record<string, unknown>): Record<string, unknown> {
  const data = payload.data ?? payload.Data ?? payload;
  if (Array.isArray(data)) {
    const output: Record<string, unknown> = {};
    for (const item of data) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const record = item as Record<string, unknown>;
      const key = typeof record.key === "string" ? record.key : typeof record.Key === "string" ? record.Key : undefined;
      if (key) {
        output[key] = record.value ?? record.Value ?? record;
      }
    }
    return output;
  }
  if (data && typeof data === "object") {
    return data as Record<string, unknown>;
  }
  return payload;
}

function isInvalid(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && (value as { invalid?: unknown }).invalid === true);
}

function scalar(value: unknown): number | string | boolean | undefined {
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["doubleValue", "floatValue", "intValue", "longValue", "stringValue", "booleanValue", "value"]) {
      const nested = record[key];
      if (typeof nested === "number" || typeof nested === "string" || typeof nested === "boolean") {
        return nested;
      }
    }
  }
  return undefined;
}

function numberField(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}
