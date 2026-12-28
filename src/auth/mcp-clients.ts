import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { assertKnownBlockedCommands } from "../mcp/tool-catalog.js";
import { parseBlockedCommandArray } from "../safety.js";
import { parseToolsets } from "../toolsets.js";
import { AppError, type McpClientProfile } from "../types.js";

const MIN_TOKEN_LENGTH = 16;
const PROFILE_KEYS = new Set([
  "id",
  "label",
  "token",
  "default_vehicle",
  "defaultVehicle",
  "read_only",
  "readOnly",
  "allow_sensitive_commands",
  "allowSensitiveCommands",
  "allowed_vehicles",
  "allowedVehicles",
  "allow_energy",
  "allowEnergy",
  "blocked_commands",
  "blockedCommands",
  "live_read_daily_cap",
  "liveReadDailyCap",
  "toolsets",
]);

interface RawClientProfile {
  id?: unknown;
  label?: unknown;
  token?: unknown;
  default_vehicle?: unknown;
  defaultVehicle?: unknown;
  read_only?: unknown;
  readOnly?: unknown;
  allow_sensitive_commands?: unknown;
  allowSensitiveCommands?: unknown;
  allowed_vehicles?: unknown;
  allowedVehicles?: unknown;
  allow_energy?: unknown;
  allowEnergy?: unknown;
  blocked_commands?: unknown;
  blockedCommands?: unknown;
  live_read_daily_cap?: unknown;
  liveReadDailyCap?: unknown;
  toolsets?: unknown;
}

export function loadMcpClients(env: NodeJS.ProcessEnv = process.env): McpClientProfile[] {
  const clients: McpClientProfile[] = [];
  const fallback = optional(env.MCP_AUTH_TOKEN);
  if (fallback) {
    clients.push({
      id: "default",
      token: fallback,
      defaultVehicle: undefined,
      readOnly: undefined,
      allowSensitiveCommands: undefined,
      allowedVehicles: undefined,
      allowEnergy: undefined,
      blockedCommands: undefined,
      liveReadDailyCap: undefined,
      toolsets: undefined,
    });
  }

  const rawJson = optional(env.MCP_AUTH_TOKENS) ?? readTokensFile(optional(env.MCP_AUTH_TOKENS_FILE));
  if (rawJson) {
    for (const profile of parseClientProfiles(rawJson, env)) {
      if (clients.some((client) => tokensEqual(client.token, profile.token))) {
        throw new AppError("duplicate_mcp_auth_token", "Each MCP bearer token must be unique.");
      }
      if (clients.some((client) => client.id === profile.id)) {
        throw new AppError("duplicate_mcp_client_id", `Duplicate MCP client id '${profile.id}'.`);
      }
      clients.push(profile);
    }
  }

  return clients;
}

export function assertHttpAuthConfigured(clients: McpClientProfile[], fallbackToken: string | undefined): void {
  if (clients.length === 0 && !fallbackToken) {
    throw new AppError(
      "missing_mcp_auth_token",
      "MCP_AUTH_TOKEN, MCP_AUTH_TOKENS, or MCP_AUTH_TOKENS_FILE is required when MCP_TRANSPORT=http so /mcp is not left unauthenticated.",
    );
  }
  const tokens = clients.length > 0 ? clients.map((client) => client.token) : fallbackToken ? [fallbackToken] : [];
  if (tokens.some((token) => token.length < MIN_TOKEN_LENGTH)) {
    throw new AppError(
      "short_mcp_auth_token",
      "Each MCP bearer token must be at least 16 characters when MCP_TRANSPORT=http.",
    );
  }
}

export function matchMcpClient(presented: string, clients: McpClientProfile[]): McpClientProfile | undefined {
  let matched: McpClientProfile | undefined;
  let matchedFlag = 0;
  for (const client of clients) {
    const equal = tokensEqual(presented, client.token) ? 1 : 0;
    matchedFlag |= equal;
    if (equal === 1) {
      matched = client;
    }
  }
  return matchedFlag === 1 ? matched : undefined;
}

export function tokensEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

export function parseMcpClientsJson(raw: string, env: NodeJS.ProcessEnv = process.env): McpClientProfile[] {
  return parseClientProfiles(raw, env);
}

export function serializeMcpClientProfiles(clients: McpClientProfile[]): string {
  const entries = clients.map((client) => {
    const entry: Record<string, unknown> = {
      id: client.id,
      token: client.token,
    };
    if (client.defaultVehicle) {
      entry.default_vehicle = client.defaultVehicle;
    }
    if (client.readOnly !== undefined) {
      entry.read_only = client.readOnly;
    }
    if (client.allowSensitiveCommands !== undefined) {
      entry.allow_sensitive_commands = client.allowSensitiveCommands;
    }
    if (client.allowedVehicles) {
      entry.allowed_vehicles = client.allowedVehicles;
    }
    if (client.allowEnergy !== undefined) {
      entry.allow_energy = client.allowEnergy;
    }
    if (client.blockedCommands) {
      entry.blocked_commands = client.blockedCommands;
    }
    if (client.liveReadDailyCap !== undefined) {
      entry.live_read_daily_cap = client.liveReadDailyCap;
    }
    if (client.toolsets) {
      entry.toolsets = client.toolsets;
    }
    return entry;
  });
  return `${JSON.stringify(entries, null, 2)}\n`;
}

function parseClientProfiles(raw: string, env: NodeJS.ProcessEnv): McpClientProfile[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new AppError("invalid_mcp_auth_tokens", "MCP_AUTH_TOKENS must be valid JSON.");
  }

  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? Object.entries(parsed as Record<string, unknown>).map(([id, value]) =>
          value && typeof value === "object" ? { id, ...(value as Record<string, unknown>) } : { id, token: value },
        )
      : undefined;
  if (!entries) {
    throw new AppError("invalid_mcp_auth_tokens", "MCP_AUTH_TOKENS must be a JSON array or object.");
  }

  return entries.map((entry, index) => normalizeProfile(entry, index, env));
}

function normalizeProfile(entry: unknown, index: number, env: NodeJS.ProcessEnv): McpClientProfile {
  if (!entry || typeof entry !== "object") {
    throw new AppError("invalid_mcp_auth_tokens", "Each MCP_AUTH_TOKENS entry must be an object.");
  }
  const raw = entry as RawClientProfile;
  for (const key of Object.keys(entry as Record<string, unknown>)) {
    if (!PROFILE_KEYS.has(key)) {
      throw new AppError("invalid_mcp_auth_tokens", `Unknown MCP client profile key '${key}'.`);
    }
  }
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!token) {
    throw new AppError("invalid_mcp_auth_tokens", "Each MCP_AUTH_TOKENS entry needs a token.");
  }
  const idSource = typeof raw.id === "string" ? raw.id : typeof raw.label === "string" ? raw.label : `client-${index + 1}`;
  const id = idSource.trim() || `client-${index + 1}`;
  return {
    id,
    token,
    defaultVehicle: stringOrUndefined(raw.default_vehicle ?? raw.defaultVehicle),
    readOnly: boolOrUndefined(raw.read_only ?? raw.readOnly),
    allowSensitiveCommands: boolOrUndefined(raw.allow_sensitive_commands ?? raw.allowSensitiveCommands),
    allowedVehicles: parseAllowedVehicles(raw),
    allowEnergy: boolOrUndefined(raw.allow_energy ?? raw.allowEnergy),
    blockedCommands: parseClientBlockedCommands(raw),
    liveReadDailyCap: parseClientLiveReadCap(raw, env),
    toolsets: parseClientToolsets(raw),
  };
}

function parseClientToolsets(raw: RawClientProfile): string[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(raw, "toolsets") || raw.toolsets === undefined) {
    return undefined;
  }
  if (typeof raw.toolsets === "string") {
    return parseToolsets(raw.toolsets);
  }
  if (Array.isArray(raw.toolsets) && raw.toolsets.every((item) => typeof item === "string")) {
    return parseToolsets(raw.toolsets as string[]);
  }
  throw new AppError("invalid_mcp_auth_tokens", "toolsets must be an array of toolset names.");
}

function parseClientLiveReadCap(raw: RawClientProfile, env: NodeJS.ProcessEnv): number | undefined {
  const present = Object.prototype.hasOwnProperty.call(raw, "live_read_daily_cap")
    ? raw.live_read_daily_cap
    : Object.prototype.hasOwnProperty.call(raw, "liveReadDailyCap")
      ? raw.liveReadDailyCap
      : undefined;
  if (present === undefined) {
    return undefined;
  }
  const parsed = typeof present === "number" ? present : typeof present === "string" ? Number.parseInt(present, 10) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AppError("invalid_mcp_auth_tokens", "live_read_daily_cap must be a positive integer.");
  }
  const globalCap = Number.parseInt(env.TESLA_LIVE_READ_DAILY_CAP ?? "20", 10);
  const ceiling = Number.isFinite(globalCap) && globalCap > 0 ? globalCap : 20;
  if (parsed > ceiling) {
    throw new AppError(
      "invalid_mcp_auth_tokens",
      `live_read_daily_cap cannot exceed the global TESLA_LIVE_READ_DAILY_CAP of ${ceiling}.`,
    );
  }
  return parsed;
}

function parseClientBlockedCommands(raw: RawClientProfile): string[] | undefined {
  const present = Object.prototype.hasOwnProperty.call(raw, "blocked_commands")
    ? raw.blocked_commands
    : Object.prototype.hasOwnProperty.call(raw, "blockedCommands")
      ? raw.blockedCommands
      : undefined;
  if (present === undefined) {
    return undefined;
  }
  return assertKnownBlockedCommands(parseBlockedCommandArray(present, "blocked_commands"), "blocked_commands");
}

function parseAllowedVehicles(raw: RawClientProfile): string[] | undefined {
  const present = Object.prototype.hasOwnProperty.call(raw, "allowed_vehicles")
    ? raw.allowed_vehicles
    : Object.prototype.hasOwnProperty.call(raw, "allowedVehicles")
      ? raw.allowedVehicles
      : undefined;
  if (present === undefined) {
    return undefined;
  }
  if (!Array.isArray(present) || present.length === 0) {
    throw new AppError(
      "invalid_mcp_auth_tokens",
      "allowed_vehicles must be a non-empty array of non-empty strings.",
    );
  }
  const items: string[] = [];
  for (const item of present) {
    if (typeof item !== "string" || !item.trim()) {
      throw new AppError(
        "invalid_mcp_auth_tokens",
        "allowed_vehicles must be a non-empty array of non-empty strings.",
      );
    }
    items.push(item.trim());
  }
  return items;
}

function readTokensFile(path: string | undefined): string | undefined {
  if (!path) {
    return undefined;
  }
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new AppError("mcp_auth_tokens_file_unreadable", "Unable to read MCP_AUTH_TOKENS_FILE.");
  }
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function boolOrUndefined(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "1" || normalized === "true" || normalized === "yes") {
      return true;
    }
    if (normalized === "0" || normalized === "false" || normalized === "no") {
      return false;
    }
  }
  return undefined;
}

