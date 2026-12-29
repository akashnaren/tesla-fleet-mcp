import { SENSITIVE_COMMANDS } from "../safety.js";
import { COMMANDS } from "./commands.js";
import { ALL_TOOL_NAMES, REQUIRED_WORKFLOW_COMMAND_TOOLS, type ToolName } from "./tool-catalog.js";

export type ToolTier = "read" | "command" | "sensitive";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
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
  get_vehicle_data: "Live vehicle_data. Compact JSON unless raw:true.",
  get_vehicle_data_cached: "Cached vehicle data. Never wakes.",
  get_vehicle_snapshot: "Snapshot; refresh cache when stale. Never wakes.",
  get_vehicle_location: "Live location while online. Never wakes.",
  get_api_usage: "Local billed Fleet call counts.",
  fleet_status: "Fleet status and signing requirement.",
  mobile_enabled: "Mobile access enabled?",
  nearby_charging_sites: "Nearby charging sites.",
  recent_alerts: "Recent vehicle alerts.",
  release_notes: "Firmware release notes.",
  service_data: "Vehicle service status.",
  share_invites: "Active share invites.",
  share_invite_create: "Create a driver share invite.",
  share_invite_redeem: "Redeem a share invite. Blocked for allowlisted clients.",
  share_invite_revoke: "Revoke a share invite.",
  service_history: "Service history.",
  service_history_visit: "One service visit.",
  drivers_remove: "Remove a driver's access.",
  fleet_telemetry_config_create: "Configure fleet telemetry.",
  fleet_telemetry_config_delete: "Delete fleet telemetry config.",
  fleet_telemetry_error_vins: "VINs with telemetry errors.",
  energy_site_status: "Energy site status.",
  energy_charger_live_status: "Wall Connector live status.",
  energy_backup_time_remaining: "Backup time remaining.",
  energy_tariff_rate: "Energy site tariff.",
  vehicle_specs: "Vehicle specs. Needs vehicle_specs.",
  warranty_details: "Warranty details.",
  drivers: "Allowed drivers.",
  fleet_telemetry_config_get: "Fleet telemetry config.",
  fleet_telemetry_errors: "Fleet telemetry errors.",
  eligible_subscriptions: "Eligible subscriptions.",
  eligible_upgrades: "Eligible upgrades.",
  options: "Vehicle options.",
  user_me: "Tesla user profile.",
  user_region: "User region and API base.",
  user_feature_config: "User feature flags.",
  user_orders: "Active user orders.",
  charging_history: "Charging history. Needs vehicle_charging_cmds.",
  charging_invoice: "Charging invoice PDF. Needs vehicle_charging_cmds.",
  charging_sessions: "Charging sessions. Needs vehicle_charging_cmds.",
  energy_products: "Tesla energy products.",
  energy_live_status: "Live energy site status.",
  energy_site_info: "Energy site info.",
  energy_calendar_history: "Energy calendar history.",
  energy_backup_reserve: "Set backup reserve. Needs confirm.",
  energy_operation_mode: "Set energy mode. Needs confirm.",
  energy_storm_mode: "Set Storm Watch. Needs confirm.",
  energy_time_of_use_settings: "Update time-of-use settings. Needs confirm.",
  energy_off_grid_vehicle_charging_reserve: "Set off-grid charge reserve. Needs confirm.",
  energy_grid_import_export: "Set grid import/export. Needs confirm.",
  energy_charge_history: "Wall Connector charge history.",
  partner_public_key: "Partner public key for a domain.",
  partner_telemetry_errors: "Partner telemetry errors.",
  partner_register: "Register partner domain.",
  tesla_status: "Config, proxy, and token health.",
  fleet_summary: "Zero-wake fleet digest.",
  check_trip_readiness: "Zero-wake trip check.",
  check_overnight_readiness: "Zero-wake overnight audit.",
  estimate_charge_time: "Zero-wake charge-time estimate.",
  get_api_budget_report: "Zero-wake billed-call budget.",
  get_charging_summary:
    "Charging rollup. charging_minutes is start-to-stop duration or null. billed_minutes is billed fee minutes. Needs vehicle_charging_cmds.",
  get_command_audit_log: "Redacted write audit log.",
  get_call_friction_log: "Redacted tool-call friction log.",
  prepare_for_departure: "Departure workflow. No wake unless wake_if_asleep.",
  secure_vehicle: "Overnight secure workflow. No wake unless wake_if_asleep.",
  prepare_drive: "Range check, optional climate, then destination.",
};

const SENSITIVE_SET = new Set<string>(SENSITIVE_COMMANDS);
const LOCAL_ONLY_TOOLS = new Set(["get_api_usage", "get_command_audit_log", "get_call_friction_log"]);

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
      openWorldHint: !LOCAL_ONLY_TOOLS.has(name),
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

