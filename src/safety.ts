import { AppError, type AppConfig, type SafetyLevel } from "./types.js";

export const SENSITIVE_COMMANDS = [
  "door_unlock",
  "actuate_trunk",
  "remote_start_drive",
  "window_control",
  "erase_user_data",
] as const;

export function safetyLevelFor(toolName: string, kind: "read" | "write"): SafetyLevel {
  if (kind === "read") {
    return "read";
  }
  if ((SENSITIVE_COMMANDS as readonly string[]).includes(toolName)) {
    return "sensitive";
  }
  return "command";
}

export function assertSafeToExecute(
  config: AppConfig,
  toolName: string,
  level: SafetyLevel,
  confirm: boolean | undefined,
): void {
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
