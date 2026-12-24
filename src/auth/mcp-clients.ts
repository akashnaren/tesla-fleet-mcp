import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { assertKnownBlockedCommands } from "../mcp/tool-catalog.js";
import { parseBlockedCommandArray } from "../safety.js";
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
    });
  }

  const rawJson = optional(env.MCP_AUTH_TOKENS) ?? readTokensFile(optional(env.MCP_AUTH_TOKENS_FILE));
  if (rawJson) {
    for (const profile of parseClientProfiles(rawJson)) {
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

export function parseMcpClientsJson(raw: string): McpClientProfile[] {
  return parseClientProfiles(raw);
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
    return entry;
  });
  return `${JSON.stringify(entries, null, 2)}\n`;
}

function parseClientProfiles(raw: string): McpClientProfile[] {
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

  return entries.map((entry, index) => normalizeProfile(entry, index));
}

function normalizeProfile(entry: unknown, index: number): McpClientProfile {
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
  };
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

