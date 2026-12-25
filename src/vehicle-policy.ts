export const OWNER_VIN = "7SAYGDEE5PA042427";
export const APPROVAL_VIN = "7SAYGDEE1RF152509";

export const ONE_TIME_COMMANDS = ["actuate_trunk", "remote_start_drive"] as const;

export const VEHICLE_ACCESS_TTL_MS = 15 * 60 * 1000;
export const VEHICLE_ACCESS_MAX_TTL_MS = 60 * 60 * 1000;
export const COMMAND_GRANT_TTL_MS = 5 * 60 * 1000;
export const PENDING_TTL_MS = 15 * 60 * 1000;
export const MIN_APPROVAL_SECRET_LENGTH = 16;

export type KnownVinRole = "owner" | "approval" | "unknown";

export function normalizeVin(vin: string): string {
  return vin.trim().toUpperCase();
}

export function vinRole(vin: string): KnownVinRole {
  const normalized = normalizeVin(vin);
  if (normalized === OWNER_VIN) {
    return "owner";
  }
  if (normalized === APPROVAL_VIN) {
    return "approval";
  }
  return "unknown";
}

export function isOneTimeCommand(tool: string): boolean {
  return (ONE_TIME_COMMANDS as readonly string[]).includes(tool.trim().toLowerCase());
}

export function vinSuffix(vin: string): string {
  const normalized = normalizeVin(vin);
  return normalized.length >= 4 ? normalized.slice(-4) : "none";
}
