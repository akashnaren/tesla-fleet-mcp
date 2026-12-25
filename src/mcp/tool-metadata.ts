import { SENSITIVE_COMMANDS } from "../safety.js";
import { COMMANDS } from "./commands.js";
import { ALL_TOOL_NAMES, REQUIRED_WORKFLOW_COMMAND_TOOLS, type ToolName } from "./tool-catalog.js";

export type ToolTier = "read" | "command" | "sensitive";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
}

export interface ToolMetadata {
  name: ToolName;
  tier: ToolTier;
  sensitive: boolean;
  wakes_car: boolean;
  billed: boolean;
  needs_proxy: boolean;
  description: string;
  annotations: ToolAnnotations;
}

const ENERGY_WRITE_TOOLS = new Set([
  "energy_backup_reserve",
  "energy_operation_mode",
  "energy_storm_mode",
  "energy_time_of_use_settings",
  "energy_off_grid_vehicle_charging_reserve",
  "energy_grid_import_export",
]);

const BILLED_READ_TOOLS = new Set([
  "get_vehicle_data",
  "get_vehicle_location",
  "vehicle_specs",
  "nearby_charging_sites",
]);

const PROXY_TOOLS = new Set([
  ...COMMANDS.filter((command) => command.name !== "wake_up" && !command.restOnly).map((command) => command.name),
  "fleet_telemetry_config_create",
]);

const READ_DESCRIPTIONS: Record<string, string> = {
  list_vehicles: "List allowed vehicles as VehicleSummary objects.",
  get_vehicle: "Get vehicle details for a selected vehicle.",
  get_vehicle_data:
    "Live vehicle_data; cached if offline or over cap. No wake or location.",
  get_vehicle_data_cached:
    "Free last-reported cached vehicle data. Works while asleep. Never wakes.",
  get_vehicle_snapshot:
    "Snapshot, re-read from cache when stale. Never wakes.",
  get_vehicle_location: "Live location_data while online. Never wakes. Shows a location-sharing icon on the car.",
  get_api_usage: "Local billed Fleet call counts for today and this month.",
  fleet_status: "Fleet status and command-signing requirement per VIN.",
  mobile_enabled: "Check whether mobile access is enabled.",
  nearby_charging_sites: "List nearby charging sites.",
  recent_alerts: "List recent vehicle alerts.",
  release_notes: "Get firmware release notes.",
  service_data: "Get vehicle service status.",
  share_invites: "List active share invites.",
  share_invite_create: "Create a single-use driver share invite.",
  share_invite_redeem: "Redeem a share invite code. Refused for vehicle-allowlisted clients.",
  share_invite_revoke: "Revoke a share invite.",
  service_history: "Service history records.",
  service_history_visit: "One service visit.",
  drivers_remove: "Remove a driver's access.",
  fleet_telemetry_config_create: "Configure fleet telemetry for up to 100 VINs.",
  fleet_telemetry_config_delete: "Remove a vehicle's fleet telemetry config.",
  fleet_telemetry_error_vins: "VINs with fleet telemetry errors.",
  energy_site_status: "Energy site status.",
  energy_charger_live_status: "Wall Connector live status.",
  energy_backup_time_remaining: "Powerwall backup time remaining.",
  energy_tariff_rate: "Energy site tariff rate.",
  vehicle_specs: "Get vehicle specs. Partner token; billed.",
  warranty_details: "Get warranty details.",
  drivers: "List allowed drivers.",
  fleet_telemetry_config_get: "Get fleet telemetry configuration.",
  fleet_telemetry_errors: "Get recent fleet telemetry errors.",
  eligible_subscriptions: "Get eligible subscriptions.",
  eligible_upgrades: "Get eligible upgrades.",
  options: "Get vehicle option details.",
  user_me: "Get the authenticated Tesla user profile.",
  user_region: "Get the user's region and Fleet API base URL.",
  user_feature_config: "Get user feature flags.",
  user_orders: "Get active user orders.",
  charging_history: "Paginated charging history.",
  charging_invoice: "Download a charging invoice PDF as base64.",
  charging_sessions: "Charging sessions. Business fleet accounts only.",
  energy_products: "List Tesla energy products.",
  energy_live_status: "Live energy site status.",
  energy_site_info: "Energy site info.",
  energy_calendar_history: "Energy site calendar history.",
  energy_backup_reserve: "Set backup reserve percent. Needs confirm.",
  energy_operation_mode: "Set energy operation mode. Needs confirm.",
  energy_storm_mode: "Enable or disable Storm Watch. Needs confirm.",
  energy_time_of_use_settings: "Update time-of-use tariff settings. Needs confirm.",
  energy_off_grid_vehicle_charging_reserve: "Set off-grid vehicle charging reserve. Needs confirm.",
  energy_grid_import_export: "Configure grid charging and export rules. Needs confirm.",
  energy_charge_history: "Wall Connector charge history.",
  partner_public_key: "Registered partner public key for a domain.",
  partner_telemetry_errors: "Partner-level fleet telemetry errors.",
  tesla_status: "Config, proxy, and token health. No secrets.",
  fleet_summary: "Zero-wake fleet digest from fresh cached snapshots.",
  check_trip_readiness: "Zero-wake trip check from cached range. Stale cache is not ready.",
  check_overnight_readiness: "Zero-wake overnight audit; all vehicles if vin omitted.",
  estimate_charge_time: "Zero-wake charge-time estimate from cache.",
  get_api_budget_report: "Zero-wake billed-call budget estimate.",
  get_charging_summary: "Charging history rollup plus cached SoC. Never wakes.",
  get_command_audit_log: "Redacted write audit log.",
  prepare_for_departure:
    "Departure workflow with pre-flight. No wake unless wake_if_asleep.",
  secure_vehicle:
    "Overnight secure workflow. Window close needs lat/lon or cached location. No wake unless wake_if_asleep.",
  prepare_drive: "Range check, optional climate, then destination. No auto-wake.",
};

const SENSITIVE_SET = new Set<string>(SENSITIVE_COMMANDS);

function commandDescription(name: string, fallback: string): string {
  if (name === "wake_up") {
    return "Wake the vehicle. Only when explicitly requested. Never scheduled.";
  }
  if (name === "door_lock") {
    return "Lock the vehicle. Skips the command when cached state already shows locked.";
  }
  if (name === "door_unlock") {
    return "Unlock the vehicle. High-impact. Skips when cached state already shows unlocked.";
  }
  if (name === "charge_start") {
    return "Start charging. Skips when cached charging_state is already Charging or Starting.";
  }
  if (name === "charge_stop") {
    return "Stop charging. Skips when cached charging_state is already Stopped or Disconnected.";
  }
  if (name === "actuate_trunk") {
    return "Open or close a trunk. Optional intent open|close refuses a blind toggle when latch state is unknown.";
  }
  return fallback;
}

function tierFor(name: string): ToolTier {
  if (SENSITIVE_SET.has(name)) {
    return "sensitive";
  }
  if ((REQUIRED_WORKFLOW_COMMAND_TOOLS as readonly string[]).includes(name) || ENERGY_WRITE_TOOLS.has(name)) {
    return "command";
  }
  if (COMMANDS.some((command) => command.name === name)) {
    return "command";
  }
  return "read";
}

function buildMetadata(name: ToolName): ToolMetadata {
  const command = COMMANDS.find((item) => item.name === name);
  const tier = tierFor(name);
  const sensitive = tier === "sensitive" || name === "secure_vehicle";
  const wakes_car = name === "wake_up";
  const billed =
    BILLED_READ_TOOLS.has(name) ||
    Boolean(command) ||
    (REQUIRED_WORKFLOW_COMMAND_TOOLS as readonly string[]).includes(name);
  const needs_proxy = PROXY_TOOLS.has(name) || (REQUIRED_WORKFLOW_COMMAND_TOOLS as readonly string[]).includes(name);
  const description = command
    ? commandDescription(name, command.description)
    : (READ_DESCRIPTIONS[name] ?? name);
  const readOnlyHint = tier === "read";
  return {
    name,
    tier,
    sensitive,
    wakes_car,
    billed,
    needs_proxy,
    description,
    annotations: {
      readOnlyHint,
      destructiveHint: sensitive || name === "erase_user_data",
      idempotentHint: readOnlyHint || name === "door_lock" || name === "door_unlock" || name === "charge_start" || name === "charge_stop",
    },
  };
}

export const TOOL_METADATA: Record<ToolName, ToolMetadata> = Object.fromEntries(
  ALL_TOOL_NAMES.map((name) => [name, buildMetadata(name)]),
) as Record<ToolName, ToolMetadata>;

export function metadataFor(name: string): ToolMetadata {
  const metadata = TOOL_METADATA[name as ToolName];
  if (!metadata) {
    throw new Error(`Unknown tool '${name}'.`);
  }
  return metadata;
}

export function toolsByTier(tier: ToolTier): ToolName[] {
  return ALL_TOOL_NAMES.filter((name) => TOOL_METADATA[name].tier === tier);
}

export function readmeTierTable(): string {
  const rows = (["read", "command", "sensitive"] as const).map((tier) => {
    const tools = toolsByTier(tier)
      .map((name) => `\`${name}\``)
      .join(", ");
    const gate =
      tier === "read"
        ? "No confirmation"
        : tier === "command"
          ? "`confirm: true`"
          : "`TESLA_ALLOW_SENSITIVE_COMMANDS=1` and `confirm: true`";
    return `| \`${tier}\` | ${tools} | ${gate} |`;
  });
  return ["| Tier | Tools | Gate |", "| --- | --- | --- |", ...rows].join("\n");
}

