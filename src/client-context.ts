import { AsyncLocalStorage } from "node:async_hooks";
import { unionBlockedCommands } from "./safety.js";
import { AppError, type AppConfig, type McpClientProfile } from "./types.js";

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

export function effectiveSafety(config: AppConfig): {
  readOnly: boolean;
  allowSensitiveCommands: boolean;
  blockedCommands: string[];
} {
  const client = getClientContext();
  return {
    readOnly: config.readOnly || client?.readOnly === true,
    allowSensitiveCommands: config.allowSensitiveCommands && client?.allowSensitiveCommands !== false,
    blockedCommands: unionBlockedCommands(config.blockedCommands, client?.blockedCommands),
  };
}

export function hasVehicleAllowlist(): boolean {
  return Boolean(getClientContext()?.allowedVehicles?.length);
}

export function assertEnergyAccess(): void {
  if (!hasVehicleAllowlist()) {
    return;
  }
  if (getClientContext()?.allowEnergy === true) {
    return;
  }
  throw new AppError(
    "energy_not_allowed",
    "Energy site access is denied for this MCP client. Set allow_energy: true on the token to opt in.",
  );
}

export function vehicleAllowed(vin: string, displayName: string, globalAllowed?: string[]): boolean {
  if (globalAllowed?.length) {
    const vinUpper = vin.toUpperCase();
    const nameLower = displayName.toLowerCase();
    const globallyAllowed = globalAllowed.some((entry) => {
      const value = entry.trim();
      return value.toUpperCase() === vinUpper || value.toLowerCase() === nameLower;
    });
    if (!globallyAllowed) {
      return false;
    }
  }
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
