import * as z from "zod/v4";

export const vehicleField = z
  .string()
  .optional()
  .describe("VIN, display name, or substring. Falls back to TESLA_DEFAULT_VEHICLE.");

export const confirmField = z
  .boolean()
  .optional()
  .describe("Must be true to execute write/command tools in standard safety mode.");

export const verifyField = z
  .boolean()
  .optional()
  .describe("When true, re-read vehicle_data_cached after the command and include the snapshot.");

export const latField = z.number().min(-90).max(90);
export const lonField = z.number().min(-180).max(180);
export const optionalLatField = latField.optional();
export const optionalLonField = lonField.optional();

export const cabinTempCField = z.number().min(15).max(28);
export const seatHeaterPositionField = z.number().int().min(0).max(5);
export const seatCoolerPositionField = z.union([z.literal(0), z.literal(1)]);
export const autoSeatPositionField = z.union([z.literal(0), z.literal(1)]);
export const steeringWheelHeatLevelField = z.union([z.literal(0), z.literal(1), z.literal(3)]);
export const scheduleMinutesField = z.number().int().min(0).max(1439);
export const speedLimitMphField = z.number().min(50).max(90);
export const pinField = z.string().regex(/^\d{4}$/, "PIN must be exactly 4 digits.");
export const offsetSecField = z.number().int().min(0);

export const VEHICLE_DATA_ENDPOINTS = [
  "charge_state",
  "climate_state",
  "closures_state",
  "gui_settings",
  "vehicle_config",
  "vehicle_state",
] as const;

const ENDPOINT_SET = new Set<string>(VEHICLE_DATA_ENDPOINTS);

export function parseVehicleDataEndpoints(endpoints: string | undefined): string | undefined {
  if (endpoints === undefined) {
    return undefined;
  }
  const parts = endpoints
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return undefined;
  }
  const unknown = parts.filter((part) => !ENDPOINT_SET.has(part));
  if (unknown.length > 0) {
    throw new Error(`Unknown vehicle_data endpoints: ${unknown.join(", ")}`);
  }
  return parts.join(";");
}

export const endpointsField = z
  .string()
  .optional()
  .describe("Semicolon-separated vehicle_data endpoints: charge_state, climate_state, closures_state, gui_settings, vehicle_config, vehicle_state.");
