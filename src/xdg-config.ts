import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logError } from "./logger.js";
import { AppError } from "./types.js";

export interface XdgConfigFile {
  client_id?: string;
  client_secret?: string;
  region?: string;
  tokens_file?: string;
  proxy_url?: string;
  proxy_ca?: string;
  default_vin?: string;
  default_vehicle?: string;
  allowed_vins?: string[];
  nicknames?: Record<string, string>;
  read_only?: boolean;
  allow_sensitive_commands?: boolean;
  blocked_commands?: string[];
  toolsets?: string[];
  live_read_daily_cap?: number;
  partner_domain?: string;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.TESLA_CONFIG_PATH?.trim();
  if (explicit) {
    return explicit;
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    return join(xdg, "tesla-fleet-mcp", "config.json");
  }
  return join(homedir(), ".config", "tesla-fleet-mcp", "config.json");
}

export function shouldLoadXdgConfig(env: NodeJS.ProcessEnv): boolean {
  if (env.TESLA_SKIP_XDG_CONFIG === "1") {
    return false;
  }
  if (env.TESLA_CONFIG_PATH?.trim()) {
    return true;
  }
  return Boolean(env.HOME?.trim() || env.XDG_CONFIG_HOME?.trim() || env.USERPROFILE?.trim());
}

export function loadXdgConfig(env: NodeJS.ProcessEnv = process.env): XdgConfigFile | undefined {
  if (!shouldLoadXdgConfig(env)) {
    return undefined;
  }
  const path = defaultConfigPath(env);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new AppError("config_unreadable", `Unable to read config file at ${path}.`);
  }
  warnIfLoosePermissions(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new AppError("config_invalid", `Config file at ${path} is not valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError("config_invalid", `Config file at ${path} must be a JSON object.`);
  }
  return parsed as XdgConfigFile;
}

export function writeXdgConfig(path: string, config: XdgConfigFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

export function warnIfLoosePermissions(path: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      logError(`Config file ${path} permissions are ${mode.toString(8)}; expected 0600.`);
    }
  } catch {
    // Missing files are handled by the caller.
  }
}

export function xdgConfigToEnv(config: XdgConfigFile): Record<string, string> {
  const env: Record<string, string> = {};
  setIf(env, "TESLA_CLIENT_ID", config.client_id);
  setIf(env, "TESLA_CLIENT_SECRET", config.client_secret);
  setIf(env, "TESLA_REGION", config.region);
  setIf(env, "TESLA_TOKENS_FILE", config.tokens_file);
  setIf(env, "TESLA_PROXY_URL", config.proxy_url);
  setIf(env, "TESLA_PROXY_CA", config.proxy_ca);
  setIf(env, "TESLA_DEFAULT_VEHICLE", config.default_vin ?? config.default_vehicle);
  setIf(env, "TESLA_DEFAULT_VIN", config.default_vin);
  if (config.allowed_vins?.length) {
    env.TESLA_ALLOWED_VINS = config.allowed_vins.join(",");
  }
  if (config.nicknames && Object.keys(config.nicknames).length > 0) {
    env.TESLA_VEHICLE_NICKNAMES = JSON.stringify(config.nicknames);
  }
  if (config.read_only !== undefined) {
    env.TESLA_READ_ONLY = config.read_only ? "1" : "0";
  }
  if (config.allow_sensitive_commands !== undefined) {
    env.TESLA_ALLOW_SENSITIVE_COMMANDS = config.allow_sensitive_commands ? "1" : "0";
  }
  if (config.blocked_commands?.length) {
    env.TESLA_BLOCKED_COMMANDS = config.blocked_commands.join(",");
  }
  if (config.toolsets?.length) {
    env.TESLA_TOOLSETS = config.toolsets.join(",");
  }
  if (config.live_read_daily_cap !== undefined) {
    env.TESLA_LIVE_READ_DAILY_CAP = String(config.live_read_daily_cap);
  }
  setIf(env, "TESLA_PARTNER_DOMAIN", config.partner_domain);
  return env;
}

function setIf(env: Record<string, string>, key: string, value: string | undefined): void {
  if (value?.trim()) {
    env[key] = value.trim();
  }
}
