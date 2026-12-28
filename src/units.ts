const MILES_TO_KM = 1.609344;

export interface LabeledUnits {
  battery_level_percent: number | null;
  rated_range_miles: number | null;
  rated_range_km: number | null;
  inside_temp_c: number | null;
  inside_temp_f: number | null;
  odometer_miles: number | null;
  odometer_km: number | null;
}

export function milesToKm(miles: number): number {
  return Math.round(miles * MILES_TO_KM * 10) / 10;
}

export function celsiusToFahrenheit(value: number): number {
  return Math.round((value * 9) / 5 + 32);
}

export function labeledUnitsFromVehicleData(data: unknown): LabeledUnits {
  const root = asRecord(data);
  const response = asRecord(root?.response) ?? root;
  const charge = asRecord(response?.charge_state);
  const climate = asRecord(response?.climate_state);
  const vehicle = asRecord(response?.vehicle_state);
  return labeledUnits({
    battery: numberOrNull(charge?.battery_level),
    rangeMiles: numberOrNull(charge?.battery_range),
    tempC: numberOrNull(climate?.inside_temp),
    odometerMiles: numberOrNull(vehicle?.odometer),
  });
}

export function labeledUnitsFromSnapshot(snapshot: {
  charge_state?: unknown;
  climate_state?: unknown;
  vehicle_state?: unknown;
}): LabeledUnits {
  const charge = asRecord(snapshot.charge_state);
  const climate = asRecord(snapshot.climate_state);
  const vehicle = asRecord(snapshot.vehicle_state);
  return labeledUnits({
    battery: numberOrNull(charge?.battery_level),
    rangeMiles: numberOrNull(charge?.battery_range),
    tempC: numberOrNull(climate?.inside_temp),
    odometerMiles: numberOrNull(vehicle?.odometer),
  });
}

export function withLabeledUnits<T>(data: T): T | (T & { units: LabeledUnits; units_note: string }) {
  if (!data || typeof data !== "object") {
    return data;
  }
  return {
    ...(data as T & Record<string, unknown>),
    units: labeledUnitsFromVehicleData(data),
    units_note: "Labeled miles, km, °C, °F, and % SoC. Original Tesla fields are unchanged.",
  };
}

export function withSnapshotUnits<T extends Record<string, unknown>>(snapshot: T): T & { units: LabeledUnits } {
  return {
    ...snapshot,
    units: labeledUnitsFromSnapshot(snapshot),
  };
}

function labeledUnits(input: {
  battery: number | null;
  rangeMiles: number | null;
  tempC: number | null;
  odometerMiles: number | null;
}): LabeledUnits {
  return {
    battery_level_percent: input.battery,
    rated_range_miles: input.rangeMiles,
    rated_range_km: input.rangeMiles === null ? null : milesToKm(input.rangeMiles),
    inside_temp_c: input.tempC,
    inside_temp_f: input.tempC === null ? null : celsiusToFahrenheit(input.tempC),
    odometer_miles: input.odometerMiles,
    odometer_km: input.odometerMiles === null ? null : milesToKm(input.odometerMiles),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
