import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { AppError, type McpClientProfile } from "../types.js";

const MIN_TOKEN_LENGTH = 16;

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
    allowedVehicles: stringArrayOrUndefined(raw.allowed_vehicles ?? raw.allowedVehicles),
  };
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

function stringArrayOrUndefined(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  return items.length > 0 ? items : undefined;
}
