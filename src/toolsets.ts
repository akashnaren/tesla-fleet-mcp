import { ALL_TOOL_NAMES } from "./mcp/tool-catalog.js";
import { TOOL_METADATA } from "./mcp/tool-metadata.js";
import { AppError } from "./types.js";

export const TOOLSET_NAMES = [
  "core",
  "read-only",
  "driver",
  "charging",
  "energy",
  "fleet",
  "admin",
  "full",
] as const;

export type ToolsetName = (typeof TOOLSET_NAMES)[number];

const CORE_TOOLS = [
  "list_vehicles",
  "get_vehicle",
  "get_vehicle_data_cached",
  "get_vehicle_snapshot",
  "tesla_status",
  "fleet_summary",
  "get_api_usage",
] as const;

const CHARGING_TOOLS = [
  ...CORE_TOOLS,
  "charging_history",
  "charging_invoice",
  "charging_sessions",
  "nearby_charging_sites",
  "get_charging_summary",
  "estimate_charge_time",
  "charge_start",
  "charge_stop",
  "charge_port_door_open",
  "charge_port_door_close",
  "set_charge_limit",
  "set_charging_amps",
  "charge_standard",
  "charge_max_range",
  "set_scheduled_charging",
  "set_scheduled_departure",
  "add_charge_schedule",
  "remove_charge_schedule",
] as const;

const DRIVER_TOOLS = [
  ...CORE_TOOLS,
  "get_vehicle_data",
  "check_trip_readiness",
  "check_overnight_readiness",
  "prepare_drive",
  "prepare_for_departure",
  "secure_vehicle",
  "door_lock",
  "door_unlock",
  "auto_conditioning_start",
  "auto_conditioning_stop",
  "set_temps",
  "charge_start",
  "charge_stop",
  "set_charge_limit",
  "flash_lights",
  "honk_horn",
] as const;

const FLEET_TOOLS = [
  ...CORE_TOOLS,
  "fleet_status",
  "drivers",
  "share_invites",
  "vehicle_specs",
  "warranty_details",
  "fleet_telemetry_config_get",
  "fleet_telemetry_errors",
  "fleet_telemetry_error_vins",
  "partner_public_key",
  "partner_telemetry_errors",
  "partner_register",
] as const;

export function parseToolsets(value: string | string[] | undefined): ToolsetName[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const raw = Array.isArray(value) ? value : value.split(",");
  const names = raw.map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (names.length === 0) {
    return undefined;
  }
  const unknown = names.filter((name) => !isToolsetName(name));
  if (unknown.length > 0) {
    throw new AppError("toolsets_invalid", `Unknown toolset names: ${unknown.join(", ")}.`);
  }
  return names as ToolsetName[];
}

export function toolsForToolsets(toolsets: readonly string[] | undefined): Set<string> | undefined {
  if (!toolsets?.length || toolsets.includes("full")) {
    return undefined;
  }
  const allowed = new Set<string>();
  for (const toolset of toolsets) {
    for (const name of namesForToolset(toolset as ToolsetName)) {
      allowed.add(name);
    }
  }
  return allowed;
}

export function toolAllowedByToolsets(name: string, toolsets: readonly string[] | undefined): boolean {
  const allowed = toolsForToolsets(toolsets);
  return !allowed || allowed.has(name);
}

export function mergedToolsets(
  globalToolsets: readonly string[] | undefined,
  clientToolsets: readonly string[] | undefined,
): Set<string> | undefined {
  const globalTools = toolsForToolsets(globalToolsets);
  const clientTools = toolsForToolsets(clientToolsets);
  if (!globalTools) {
    return clientTools;
  }
  if (!clientTools) {
    return globalTools;
  }
  return new Set([...clientTools].filter((name) => globalTools.has(name)));
}

function namesForToolset(name: ToolsetName): readonly string[] {
  switch (name) {
    case "core":
      return CORE_TOOLS;
    case "read-only":
      return ALL_TOOL_NAMES.filter((tool) => TOOL_METADATA[tool]?.tier === "read");
    case "driver":
      return DRIVER_TOOLS;
    case "charging":
      return CHARGING_TOOLS;
    case "energy":
      return ALL_TOOL_NAMES.filter((tool) => tool.startsWith("energy_"));
    case "fleet":
      return FLEET_TOOLS;
    case "admin":
      return ALL_TOOL_NAMES.filter((tool) => TOOL_METADATA[tool]?.tier !== "read" || tool.startsWith("partner_"));
    case "full":
      return ALL_TOOL_NAMES;
    default: {
      const exhaustive: never = name;
      throw new AppError("toolsets_invalid", `Unhandled toolset: ${String(exhaustive)}`);
    }
  }
}

function isToolsetName(value: string): value is ToolsetName {
  return (TOOLSET_NAMES as readonly string[]).includes(value);
}
