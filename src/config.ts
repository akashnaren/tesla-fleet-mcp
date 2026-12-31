import { dirname, join } from "node:path";
import { loadMcpClients } from "./auth/mcp-clients.js";
import {
  DEFAULT_FRESH_MAX_AGE_MS,
  DEFAULT_VEHICLE_IDENTITY_TTL_MS,
  DEFAULT_VEHICLE_LIST_TTL_MS,
} from "./freshness.js";
import { DEFAULT_HTTP_TIMEOUT_MS } from "./http-timeout.js";
import { assertKnownBlockedCommands } from "./mcp/tool-catalog.js";
import {
  DEFAULT_POLLER_DAY_INTERVAL_MS,
  DEFAULT_POLLER_NIGHT_INTERVAL_MS,
} from "./poller-schedule.js";
import { AUTH_BASE, fleetApiBaseFor, parseRegion } from "./regions.js";
import { parseBlockedCommandList } from "./safety.js";
import { parseToolsets } from "./toolsets.js";
import { DEFAULT_BILLING_MARGIN_USD, DEFAULT_SIGNAL_BUDGET } from "./api-pricing.js";
import {
  DEFAULT_RECEIVE_END_HOUR,
  DEFAULT_RECEIVE_START_HOUR,
  DEFAULT_RECEIVE_TIME_ZONE,
  validateReceiveSchedule,
} from "./telemetry-schedule.js";
import { AppError, type AppConfig } from "./types.js";
import { loadXdgConfig, xdgConfigToEnv } from "./xdg-config.js";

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
  const fileEnv = xdgConfigToEnv(loadXdgConfig(env) ?? {});
  const merged: NodeJS.ProcessEnv = { ...fileEnv };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== "") {
      merged[key] = value;
    }
  }
  env = merged;
  const region = parseRegion(env.TESLA_REGION);
  const receiveStartHour = parseHour(env.TESLA_TELEMETRY_RECEIVE_START_HOUR, DEFAULT_RECEIVE_START_HOUR, 0, 23);
  const receiveEndHour = parseHour(env.TESLA_TELEMETRY_RECEIVE_END_HOUR, DEFAULT_RECEIVE_END_HOUR, 1, 24);
  const receiveTimeZone = optional(env.TESLA_TELEMETRY_RECEIVE_TZ) ?? DEFAULT_RECEIVE_TIME_ZONE;
  validateReceiveSchedule({
    startHour: receiveStartHour,
    endHour: receiveEndHour,
    timeZone: receiveTimeZone,
  });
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
    defaultVehicle: optional(env.TESLA_DEFAULT_VIN) ?? optional(env.TESLA_DEFAULT_VEHICLE),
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
    vehicleIdentityTtlMs: parsePositiveInt(env.TESLA_VEHICLE_IDENTITY_TTL_MS, DEFAULT_VEHICLE_IDENTITY_TTL_MS),
    usageFile: usageFileFromEnv(env),
    snapshotWebhookUrl: optional(env.TESLA_SNAPSHOT_WEBHOOK_URL),
    snapshotWebhookVehicles: parseWebhookVehicles(env.TESLA_SNAPSHOT_WEBHOOK_VEHICLES),
    snapshotFile: sidecarFileFromEnv(env, "TESLA_SNAPSHOT_FILE", "snapshots.json"),
    auditFile: sidecarFileFromEnv(env, "TESLA_AUDIT_FILE", "command-audit.jsonl"),
    telemetryFilterLogFile: telemetryFilterLogFromEnv(env),
    callLogFile: sidecarFileFromEnv(env, "TESLA_CALL_LOG_FILE", "call-friction.sqlite"),
    allowedVins: parseAllowedVins(env.TESLA_ALLOWED_VINS),
    vehicleNicknames: parseNicknames(env.TESLA_VEHICLE_NICKNAMES),
    toolsets: parseToolsets(env.TESLA_TOOLSETS),
    telemetryReceiverEnabled: envFlag(env.TESLA_TELEMETRY_RECEIVER),
    telemetryReceiverToken: optional(env.TESLA_TELEMETRY_TOKEN),
    longevityEnabled: envFlag(env.TESLA_LONGEVITY),
    longevityFile: sidecarFileFromEnv(env, "TESLA_LONGEVITY_FILE", "longevity.sqlite"),
    telemetryBudgetFile: sidecarFileFromEnv(env, "TESLA_TELEMETRY_BUDGET_FILE", "telemetry-budget.json"),
    telemetrySignalBudget: Math.min(
      DEFAULT_SIGNAL_BUDGET,
      parsePositiveInt(env.TESLA_TELEMETRY_SIGNAL_BUDGET, DEFAULT_SIGNAL_BUDGET),
    ),
    telemetryBillingMarginUsd: parseNonNegativeNumber(env.TESLA_TELEMETRY_BILLING_MARGIN_USD, DEFAULT_BILLING_MARGIN_USD),
    telemetryReceiveStartHour: receiveStartHour,
    telemetryReceiveEndHour: receiveEndHour,
    telemetryReceiveTimeZone: receiveTimeZone,
    telemetryMqttUrl: optional(env.TESLA_TELEMETRY_MQTT_URL),
    telemetryMqttUsername: optional(env.TESLA_TELEMETRY_MQTT_USERNAME),
    telemetryMqttPassword: optional(env.TESLA_TELEMETRY_MQTT_PASSWORD),
    telemetryMqttTopicBase: optional(env.TESLA_TELEMETRY_MQTT_TOPIC_BASE) ?? "telemetry",
    telemetryMtlsEnabled: envFlag(env.TESLA_TELEMETRY_MTLS),
    telemetryMtlsPort: parsePositiveInt(env.TESLA_TELEMETRY_MTLS_PORT, 8443),
    telemetryMtlsBind: optional(env.TESLA_TELEMETRY_MTLS_BIND) ?? "127.0.0.1",
    telemetryTlsCert: optional(env.TESLA_TELEMETRY_TLS_CERT),
    telemetryTlsKey: optional(env.TESLA_TELEMETRY_TLS_KEY),
    telemetryClientCa: optional(env.TESLA_TELEMETRY_CLIENT_CA),
    bindHost: optional(env.MCP_BIND_HOST) ?? "127.0.0.1",
    wakeTimeoutMs: parsePositiveInt(env.TESLA_WAKE_TIMEOUT_MS, 8_000),
    wakeWaitDeadlineMs: parsePositiveInt(env.TESLA_WAKE_WAIT_DEADLINE_MS, 12_000),
  };
}

function parseAllowedVins(value: string | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const vins = trimmed.split(",").map((item) => item.trim().toUpperCase()).filter(Boolean);
  if (vins.length === 0) {
    throw new AppError("allowed_vins_invalid", "TESLA_ALLOWED_VINS must be a comma-separated list of VINs.");
  }
  return vins;
}

function parseNicknames(value: string | undefined): Record<string, string> | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid");
    }
    const nicknames: Record<string, string> = {};
    for (const [vin, name] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof name === "string" && name.trim()) {
        nicknames[vin.trim().toUpperCase()] = name.trim();
      }
    }
    return nicknames;
  } catch {
    throw new AppError("nicknames_invalid", "TESLA_VEHICLE_NICKNAMES must be a JSON object of VIN to nickname.");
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

function telemetryFilterLogFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const auditFile = sidecarFileFromEnv(env, "TESLA_AUDIT_FILE", "command-audit.jsonl");
  if (!auditFile) {
    return undefined;
  }
  return join(dirname(auditFile), "telemetry-filter.jsonl");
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

function parseHour(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive hours must be whole hours in range.");
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive hours must be whole hours in range.");
  }
  return parsed;
}

function parseNonNegativeNumber(value: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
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
    vehicle_identity_ttl_ms: config.vehicleIdentityTtlMs,
    snapshot_webhook_configured: Boolean(config.snapshotWebhookUrl),
    snapshot_webhook_vehicle_filter: config.snapshotWebhookVehicles ?? null,
  };
}
