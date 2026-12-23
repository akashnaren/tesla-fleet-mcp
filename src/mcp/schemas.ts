import * as z from "zod/v4";

export const vehicleField = z
  .string()
  .optional()
  .describe("VIN, display name, or substring. Falls back to TESLA_DEFAULT_VEHICLE.");

export const confirmField = z
  .boolean()
  .optional()
  .describe("Must be true to execute write/command tools in standard safety mode.");

export const vehicleConfirmShape = {
  vehicle: vehicleField,
  confirm: confirmField,
};
