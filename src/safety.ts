import { AppError, type AppConfig, type SafetyLevel } from "./types.js";

export function normalizeCommandName(value: string): string {
  return value.trim().toLowerCase();
}

export function parseBlockedCommandList(value: string | undefined, source: string): string[] {
  if (value === undefined) {
    return [];
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return [];
  }
  const entries = trimmed.split(",").map((item) => normalizeCommandName(item));
  if (entries.some((item) => item.length === 0)) {
    throw new AppError(
      "blocked_commands_invalid",
      `${source} must be a comma-separated list of MCP tool names.`,
    );
  }
  return uniqueCommandNames(entries);
}

export function parseBlockedCommandArray(value: unknown, source: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new AppError(
      "blocked_commands_invalid",
      `${source} must be an array of non-empty MCP tool names.`,
    );
  }
  return uniqueCommandNames(value.map((item) => normalizeCommandName(String(item))));
}

export function unionBlockedCommands(global: string[], client: string[] | undefined): string[] {
  return uniqueCommandNames([...global, ...(client ?? [])]);
}

function uniqueCommandNames(names: string[]): string[] {
  return [...new Set(names)];
}

export const SENSITIVE_COMMANDS = [
  "door_unlock",
  "actuate_trunk",
  "remote_start_drive",
  "window_control",
  "erase_user_data",
  "trigger_homelink",
  "set_pin_to_drive",
  "reset_pin_to_drive_pin",
  "clear_pin_to_drive_admin",
  "set_valet_mode",
  "reset_valet_pin",
  "speed_limit_activate",
  "speed_limit_deactivate",
  "speed_limit_set_limit",
  "speed_limit_clear_pin",
  "charge_port_door_open",
  "speed_limit_clear_pin_admin",
  "parental_controls_activate",
  "parental_controls_deactivate",
  "parental_controls_enable_setting",
  "parental_controls_set_speed_limit",
  "parental_controls_clear_pin_admin",
  "drivers_remove",
  "share_invite_create",
  "share_invite_redeem",
  "share_invite_revoke",
  "fleet_telemetry_config_create",
  "fleet_telemetry_config_delete",
  "partner_register",
] as const

export function safetyLevelFor(
  toolName: string,
  kind: "read" | "write",
  args: Record<string, unknown> = {},
): SafetyLevel {
  if (kind === "read") {
    return "read";
  }
  if ((SENSITIVE_COMMANDS as readonly string[]).includes(toolName)) {
    return "sensitive";
  }
  if (toolName === "sun_roof_control" && args.state === "vent") {
    return "sensitive";
  }
  if (toolName === "set_sentry_mode" && args.on === false) {
    return "sensitive";
  }
  return "command";
}

export function assertSafeToExecute(
  config: Pick<AppConfig, "readOnly" | "allowSensitiveCommands" | "blockedCommands">,
  toolName: string,
  level: SafetyLevel,
  confirm: boolean | undefined,
): void {
  const blocked = config.blockedCommands ?? [];
  if (blocked.includes(normalizeCommandName(toolName))) {
    throw new AppError(
      "command_blocked",
      `Command '${toolName}' is blocked by TESLA_BLOCKED_COMMANDS or this client's blocked_commands.`,
    );
  }

  switch (level) {
    case "read":
      return;
    case "command":
    case "sensitive":
      break;
    default: {
      const exhaustive: never = level;
      throw new AppError("invalid_safety_level", `Unhandled safety level: ${String(exhaustive)}`);
    }
  }

  if (config.readOnly) {
    throw new AppError(
      "read_only",
      `TESLA_READ_ONLY=1 blocks write tool '${toolName}'. Unset TESLA_READ_ONLY to allow commands.`,
    );
  }

  if (level === "sensitive" && !config.allowSensitiveCommands) {
    throw new AppError(
      "sensitive_blocked",
      `High-impact command '${toolName}' requires TESLA_ALLOW_SENSITIVE_COMMANDS=1 and confirm: true.`,
    );
  }

  if (confirm !== true) {
    throw new AppError(
      "confirm_required",
      `Command '${toolName}' requires confirm: true. Re-run the tool with confirm set to true after reviewing the action.`,
    );
  }
}
