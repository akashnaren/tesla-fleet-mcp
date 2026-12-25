import { dirname, join } from "node:path";
import { loadMcpClients } from "./auth/mcp-clients.js";
import { DEFAULT_FRESH_MAX_AGE_MS, DEFAULT_VEHICLE_LIST_TTL_MS } from "./freshness.js";
import { DEFAULT_HTTP_TIMEOUT_MS } from "./http-timeout.js";
import { assertKnownBlockedCommands } from "./mcp/tool-catalog.js";
import {
  DEFAULT_POLLER_DAY_INTERVAL_MS,
  DEFAULT_POLLER_NIGHT_INTERVAL_MS,
} from "./poller-schedule.js";
import { AUTH_BASE, fleetApiBaseFor, parseRegion } from "./regions.js";
import { parseBlockedCommandList } from "./safety.js";
import { AppError, type AppConfig } from "./types.js";
import { MIN_APPROVAL_SECRET_LENGTH, OWNER_VIN } from "./vehicle-policy.js";

function envFlag(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const region = parseRegion(env.TESLA_REGION);
  const transportRaw = (env.MCP_TRANSPORT ?? "stdio").trim().toLowerCase();
  const transport = transportRaw === "http" ? "http" : "stdio";
  const port = Number.parseInt(env.PORT ?? "3000", 10);

  return {
    clientId: optional(env.TESLA_CLIENT_ID),
    clientSecret: optional(env.TESLA_CLIENT_SECRET),
    refreshToken: optional(env.TESLA_REFRESH_TOKEN),
    tokensFile: optional(env.TESLA_TOKENS_FILE),
    region,
    fleetApiBase: fleetApiBaseFor(region, optional(env.TESLA_FLEET_API_BASE)),
    authBase: (optional(env.TESLA_AUTH_BASE) ?? AUTH_BASE).replace(/\/$/, ""),
    proxyUrl: optional(env.TESLA_PROXY_URL)?.replace(/\/$/, ""),
    proxyCaFile: optional(env.TESLA_PROXY_CA),
    proxyInsecure: envFlag(env.TESLA_PROXY_INSECURE),
    defaultVehicle: optional(env.TESLA_DEFAULT_VEHICLE) ?? OWNER_VIN,
    readOnly: envFlag(env.TESLA_READ_ONLY),
    allowSensitiveCommands: envFlag(env.TESLA_ALLOW_SENSITIVE_COMMANDS),
    blockedCommands: assertKnownBlockedCommands(
      parseBlockedCommandList(env.TESLA_BLOCKED_COMMANDS, "TESLA_BLOCKED_COMMANDS"),
      "TESLA_BLOCKED_COMMANDS",
    ),
    transport,
    port: Number.isFinite(port) && port >= 0 ? port : 3000,
    mcpAuthToken: optional(env.MCP_AUTH_TOKEN),
    mcpAuthTokens: loadMcpClients(env),
    mcpAuthTokensFile: optional(env.MCP_AUTH_TOKENS_FILE),
    mcpAuthTokensFromEnv: Boolean(optional(env.MCP_AUTH_TOKENS)),
    mcpAllowedOrigins: parseAllowedOrigins(env.MCP_ALLOWED_ORIGINS),
    mcpTrustProxy: envFlag(env.MCP_TRUST_PROXY),
    mcpSessionIdleTtlMs: parsePositiveInt(env.MCP_SESSION_IDLE_TTL_MS, 30 * 60 * 1000),
    mcpSessionMax: parsePositiveInt(env.MCP_SESSION_MAX, 64),
    httpTimeoutMs: parsePositiveInt(env.TESLA_HTTP_TIMEOUT_MS, DEFAULT_HTTP_TIMEOUT_MS),
    partnerDomain: optional(env.TESLA_PARTNER_DOMAIN),
    pollerEnabled: envFlag(env.TESLA_POLLER),
    pollerDayIntervalMs: parsePositiveInt(env.TESLA_POLLER_DAY_INTERVAL_MS, DEFAULT_POLLER_DAY_INTERVAL_MS),
    pollerNightIntervalMs: parsePositiveInt(env.TESLA_POLLER_NIGHT_INTERVAL_MS, DEFAULT_POLLER_NIGHT_INTERVAL_MS),
    liveReadDailyCap: parsePositiveInt(env.TESLA_LIVE_READ_DAILY_CAP, 20),
    freshMaxAgeMs: parsePositiveInt(env.TESLA_FRESH_MAX_AGE_MS, DEFAULT_FRESH_MAX_AGE_MS),
    vehicleListTtlMs: parsePositiveInt(env.TESLA_VEHICLE_LIST_TTL_MS, DEFAULT_VEHICLE_LIST_TTL_MS),
    usageFile: usageFileFromEnv(env),
    snapshotWebhookUrl: optional(env.TESLA_SNAPSHOT_WEBHOOK_URL),
    snapshotWebhookVehicles: parseWebhookVehicles(env.TESLA_SNAPSHOT_WEBHOOK_VEHICLES),
    snapshotFile: sidecarFileFromEnv(env, "TESLA_SNAPSHOT_FILE", "snapshots.json"),
    auditFile: sidecarFileFromEnv(env, "TESLA_AUDIT_FILE", "command-audit.jsonl"),
    approvalSecret: approvalSecretFromEnv(env),
    approvalFile: sidecarFileFromEnv(env, "TESLA_APPROVAL_FILE", "approvals.json"),
  };
}

function approvalSecretFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const secret = optional(env.TESLA_APPROVAL_SECRET);
  if (!secret) {
    return undefined;
  }
  if (secret.length < MIN_APPROVAL_SECRET_LENGTH) {
    throw new AppError(
      "approval_secret_invalid",
      `TESLA_APPROVAL_SECRET must be at least ${MIN_APPROVAL_SECRET_LENGTH} characters.`,
    );
  }
  const mcpTokens = [
    optional(env.MCP_AUTH_TOKEN),
    ...mcpTokenValues(env.MCP_AUTH_TOKENS),
  ].filter((value): value is string => Boolean(value));
  if (mcpTokens.includes(secret)) {
    throw new AppError(
      "approval_secret_invalid",
      "TESLA_APPROVAL_SECRET must not match an MCP bearer token.",
    );
  }
  return secret;
}

function mcpTokenValues(raw: string | undefined): string[] {
  if (!raw?.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((item) => (item && typeof item === "object" && "token" in item ? String((item as { token: unknown }).token) : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function parseWebhookVehicles(value: string | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const entries = trimmed.split(",").map((item) => item.trim());
  if (entries.length === 0 || entries.some((item) => item.length === 0)) {
    throw new AppError(
      "webhook_vehicles_invalid",
      "TESLA_SNAPSHOT_WEBHOOK_VEHICLES must be a comma-separated list of VINs or display names.",
    );
  }
  return entries;
}

function usageFileFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  return sidecarFileFromEnv(env, "TESLA_USAGE_FILE", "usage.json");
}

function sidecarFileFromEnv(env: NodeJS.ProcessEnv, key: string, fallbackName: string): string | undefined {
  const explicit = optional(env[key]);
  if (explicit) {
    return explicit;
  }
  const tokensFile = optional(env.TESLA_TOKENS_FILE);
  if (tokensFile) {
    return join(dirname(tokensFile), fallbackName);
  }
  return undefined;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseAllowedOrigins(value: string | undefined): string[] {
  if (!value?.trim()) {
    return [];
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function configHealth(config: AppConfig): Record<string, unknown> {
  return {
    region: config.region,
    fleet_api_base: config.fleetApiBase,
    has_client_id: Boolean(config.clientId),
    has_client_secret: Boolean(config.clientSecret),
    has_refresh_token: Boolean(config.refreshToken),
    tokens_file_configured: Boolean(config.tokensFile),
    proxy_configured: Boolean(config.proxyUrl),
    proxy_url: config.proxyUrl ?? null,
    default_vehicle_configured: Boolean(config.defaultVehicle),
    read_only: config.readOnly,
    allow_sensitive_commands: config.allowSensitiveCommands,
    blocked_commands: config.blockedCommands,
    transport: config.transport,
    poller_enabled: config.pollerEnabled,
    poller_day_interval_ms: config.pollerDayIntervalMs,
    poller_night_interval_ms: config.pollerNightIntervalMs,
    live_read_daily_cap: config.liveReadDailyCap,
    fresh_max_age_ms: config.freshMaxAgeMs,
    vehicle_list_ttl_ms: config.vehicleListTtlMs,
    snapshot_webhook_configured: Boolean(config.snapshotWebhookUrl),
    snapshot_webhook_vehicle_filter: config.snapshotWebhookVehicles ?? null,
    default_vehicle: config.defaultVehicle ?? null,
    approval_configured: Boolean(config.approvalSecret),
    owner_vin_suffix: "2427",
    approval_vin_suffix: "2509",
  };
}
