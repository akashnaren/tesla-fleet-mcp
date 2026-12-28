import { AppError } from "../types.js";
import { REQUIRED_COMMAND_NAMES } from "./commands.js";

export const REQUIRED_WORKFLOW_READ_TOOLS = [
  "fleet_summary",
  "check_trip_readiness",
  "check_overnight_readiness",
  "estimate_charge_time",
  "get_api_budget_report",
  "get_charging_summary",
  "get_command_audit_log",
  "get_call_friction_log",
] as const;

export const REQUIRED_WORKFLOW_COMMAND_TOOLS = ["prepare_for_departure", "secure_vehicle", "prepare_drive"] as const;

export const REQUIRED_READ_TOOLS = [
  "list_vehicles",
  "get_vehicle",
  "get_vehicle_data",
  "get_vehicle_data_cached",
  "get_vehicle_snapshot",
  "get_vehicle_location",
  "get_api_usage",
  "fleet_status",
  "mobile_enabled",
  "nearby_charging_sites",
  "recent_alerts",
  "release_notes",
  "service_data",
  "service_history",
  "service_history_visit",
  "share_invites",
  "share_invite_create",
  "share_invite_redeem",
  "share_invite_revoke",
  "vehicle_specs",
  "warranty_details",
  "drivers",
  "drivers_remove",
  "fleet_telemetry_config_get",
  "fleet_telemetry_config_create",
  "fleet_telemetry_config_delete",
  "fleet_telemetry_error_vins",
  "fleet_telemetry_errors",
  "eligible_subscriptions",
  "eligible_upgrades",
  "options",
  "user_me",
  "user_region",
  "user_feature_config",
  "user_orders",
  "charging_history",
  "charging_invoice",
  "charging_sessions",
  "energy_products",
  "energy_live_status",
  "energy_site_info",
  "energy_site_status",
  "energy_charger_live_status",
  "energy_backup_time_remaining",
  "energy_tariff_rate",
  "energy_calendar_history",
  "energy_backup_reserve",
  "energy_operation_mode",
  "energy_storm_mode",
  "energy_time_of_use_settings",
  "energy_off_grid_vehicle_charging_reserve",
  "energy_grid_import_export",
  "energy_charge_history",
  "partner_public_key",
  "partner_telemetry_errors",
  "partner_register",
  "tesla_status",
  ...REQUIRED_WORKFLOW_READ_TOOLS,
] as const;

export const ALL_TOOL_NAMES = [
  ...REQUIRED_READ_TOOLS,
  ...REQUIRED_WORKFLOW_COMMAND_TOOLS,
  ...REQUIRED_COMMAND_NAMES,
] as const;

export type ToolName = (typeof ALL_TOOL_NAMES)[number];

const TOOL_NAME_SET = new Set<string>(ALL_TOOL_NAMES);

export function isRegisteredToolName(name: string): boolean {
  return TOOL_NAME_SET.has(name.trim().toLowerCase());
}

export function unknownBlockedCommands(names: readonly string[]): string[] {
  return names.filter((name) => !isRegisteredToolName(name));
}

export function assertKnownBlockedCommands(names: string[], source: string): string[] {
  const unknown = unknownBlockedCommands(names);
  if (unknown.length > 0) {
    throw new AppError(
      "blocked_commands_invalid",
      `${source} contains unknown tool names: ${unknown.join(", ")}.`,
    );
  }
  return names;
}
