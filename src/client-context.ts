import { AsyncLocalStorage } from "node:async_hooks";
import type { AppConfig, McpClientProfile } from "./types.js";

const storage = new AsyncLocalStorage<McpClientProfile>();

export function runWithClient<T>(client: McpClientProfile, fn: () => T): T {
  return storage.run(client, fn);
}

export function getClientContext(): McpClientProfile | undefined {
  return storage.getStore();
}

export function effectiveDefaultVehicle(config: AppConfig): string | undefined {
  return getClientContext()?.defaultVehicle ?? config.defaultVehicle;
}

export function effectiveSafety(config: AppConfig): { readOnly: boolean; allowSensitiveCommands: boolean } {
  const client = getClientContext();
  return {
    readOnly: config.readOnly || client?.readOnly === true,
    allowSensitiveCommands:
      client?.allowSensitiveCommands !== undefined ? client.allowSensitiveCommands : config.allowSensitiveCommands,
  };
}

export function hasVehicleAllowlist(): boolean {
  return Boolean(getClientContext()?.allowedVehicles?.length);
}

export function vehicleAllowed(vin: string, displayName: string): boolean {
  const allowed = getClientContext()?.allowedVehicles;
  if (!allowed?.length) {
    return true;
  }
  const vinUpper = vin.toUpperCase();
  const nameLower = displayName.toLowerCase();
  return allowed.some((entry) => {
    const value = entry.trim();
    return value.toUpperCase() === vinUpper || value.toLowerCase() === nameLower;
  });
}
