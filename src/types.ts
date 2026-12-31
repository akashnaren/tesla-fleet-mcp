export type TeslaRegion = "na" | "eu" | "cn";

export type SafetyLevel = "read" | "command" | "sensitive";

export interface VehicleSummary {
  id: string;
  vehicle_id: string;
  vin: string;
  display_name: string;
  state: string;
  access_type: string | null;
  api_version: number | null;
}

export interface TokenSet {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  token_type: string;
}

export interface McpClientProfile {
  id: string;
  token: string;
  defaultVehicle: string | undefined;
  readOnly: boolean | undefined;
  allowSensitiveCommands: boolean | undefined;
  allowedVehicles: string[] | undefined;
  allowEnergy: boolean | undefined;
  blockedCommands: string[] | undefined;
  liveReadDailyCap?: number | undefined;
  toolsets?: string[] | undefined;
}

export interface AppConfig {
  clientId: string | undefined;
  clientSecret: string | undefined;
  refreshToken: string | undefined;
  tokensFile: string | undefined;
  region: TeslaRegion;
  fleetApiBase: string;
  authBase: string;
  proxyUrl: string | undefined;
  proxyCaFile: string | undefined;
  proxyInsecure: boolean;
  defaultVehicle: string | undefined;
  readOnly: boolean;
  allowSensitiveCommands: boolean;
  blockedCommands: string[];
  transport: "stdio" | "http";
  port: number;
  mcpAuthToken: string | undefined;
  mcpAuthTokens: McpClientProfile[];
  mcpAuthTokensFile: string | undefined;
  mcpAuthTokensFromEnv: boolean;
  mcpAllowedOrigins: string[];
  mcpTrustProxy: boolean;
  mcpSessionIdleTtlMs: number;
  mcpSessionMax: number;
  httpTimeoutMs: number;
  partnerDomain: string | undefined;
  pollerEnabled: boolean;
  pollerDayIntervalMs: number;
  pollerNightIntervalMs: number;
  liveReadDailyCap: number;
  freshMaxAgeMs: number;
  vehicleListTtlMs: number;
  vehicleIdentityTtlMs: number;
  usageFile: string | undefined;
  snapshotWebhookUrl: string | undefined;
  snapshotWebhookVehicles: string[] | undefined;
  snapshotFile: string | undefined;
  auditFile: string | undefined;
  telemetryFilterLogFile: string | undefined;
  callLogFile: string | undefined;
  allowedVins: string[] | undefined;
  vehicleNicknames: Record<string, string> | undefined;
  toolsets: string[] | undefined;
  telemetryReceiverEnabled: boolean;
  telemetryReceiverToken: string | undefined;
  longevityEnabled: boolean;
  longevityFile: string | undefined;
  telemetryBudgetFile: string | undefined;
  telemetrySignalBudget: number;
  telemetryBillingMarginUsd: number;
  telemetryReceiveStartHour: number;
  telemetryReceiveEndHour: number;
  telemetryReceiveTimeZone: string;
  telemetryMqttUrl: string | undefined;
  telemetryMqttUsername: string | undefined;
  telemetryMqttPassword: string | undefined;
  telemetryMqttTopicBase: string;
  telemetryMtlsEnabled: boolean;
  telemetryMtlsPort: number;
  telemetryMtlsBind: string;
  telemetryTlsCert: string | undefined;
  telemetryTlsKey: string | undefined;
  telemetryClientCa: string | undefined;
  bindHost: string;
  wakeTimeoutMs: number;
  wakeWaitDeadlineMs: number;
}

interface JsonObject {
  [key: string]: unknown;
}

export class AppError extends Error {
  readonly code: string;
  readonly details: JsonObject | undefined;

  constructor(code: string, message: string, details?: JsonObject) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}
