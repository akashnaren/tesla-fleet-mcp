import { AppError } from "../types.js";
import { redactSecrets, redactText } from "../redact.js";

export interface StructuredError {
  [key: string]: unknown;
  error: string;
  code: string;
  message: string;
  hint: string;
  retryable: boolean;
  details: unknown;
}

const HINTS: Record<string, string> = {
  confirm_required: "Ask the operator, then retry with confirm: true.",
  sensitive_blocked: "Set TESLA_ALLOW_SENSITIVE_COMMANDS=1 and pass confirm: true.",
  read_only: "This server is read-only. Unset TESLA_READ_ONLY to allow writes.",
  command_blocked: "This tool is blocked by TESLA_BLOCKED_COMMANDS or the client profile.",
  proxy_required: "Set TESLA_PROXY_URL to tesla-http-proxy before sending signed commands.",
  vehicle_required: "Pass vehicle or vin, or leave exactly one allowed car on the account.",
  vehicle_ambiguous: "Pass a full VIN or a unique nickname. Do not guess among matches.",
  vehicle_not_found: "Use list_vehicles and pass a VIN, nickname, or display name from that list.",
  vehicle_not_allowed: "Use a VIN allowed by TESLA_ALLOWED_VINS or the client allowlist.",
  vehicle_offline: "Wait until the car is online. Cached reads never wake the car.",
  live_read_cap: "Wait for the next UTC day or use a cached read.",
  usage_lock_timeout: "Retry the read after the usage file lock is free.",
  usage_lock_failed: "Retry the read after the usage file lock is available.",
  invalid_vin: "Pass a 17-character VIN.",
  partner_domain_required: "Pass domain or set TESLA_PARTNER_DOMAIN.",
  missing_scope: "Re-authorize with tesla-fleet-mcp auth url or scripts/print-authorize-url.mjs, then retry.",
  service_data_empty: "Tesla returned an empty service_data body. Retry later or use service_history.",
  service_data_not_found: "Tesla returned 404 for service_data. Retry later or use service_history.",
  service_visit_not_found: "Pass a service_visit_id from service_history for this VIN.",
  service_history_forbidden: "Tesla has no ownership start date for this vehicle, so service history is unavailable.",
};

const RETRYABLE = new Set([
  "vehicle_offline",
  "timeout",
  "rate_limited",
  "tesla_unavailable",
  "usage_lock_timeout",
  "usage_lock_failed",
]);

export function jsonResult(data: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  const redacted = redactSecrets(data);
  return {
    content: [{ type: "text", text: JSON.stringify(redacted) }],
  };
}

export function structuredResult(data: unknown): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
} {
  const redacted = redactSecrets(data);
  const structured =
    redacted && typeof redacted === "object" && !Array.isArray(redacted)
      ? (redacted as Record<string, unknown>)
      : { value: redacted };
  return {
    content: [{ type: "text", text: JSON.stringify(redacted) }],
    structuredContent: structured,
  };
}

export function capStructuredBytes(data: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  const encoded = JSON.stringify(data);
  if (Buffer.byteLength(encoded) <= maxBytes) {
    return data;
  }
  const compact: Record<string, unknown> = {
    ok: data.ok ?? null,
    truncated: true,
    read_only: nestedFlag(data.config, "read_only"),
    proxy_configured: nestedFlag(data.config, "proxy_configured"),
    token_present: nestedFlag(data.token, "present"),
    poller_enabled: nestedFlag(data.poller, "enabled"),
    snapshots: nestedNumber(data.poller, "snapshots"),
    fresh_max_age_ms: typeof data.fresh_max_age_ms === "number" ? data.fresh_max_age_ms : null,
  };
  if (Buffer.byteLength(JSON.stringify(compact)) <= maxBytes) {
    return compact;
  }
  return { ok: data.ok ?? null, truncated: true };
}

function nestedFlag(value: unknown, key: string): boolean | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const nested = (value as Record<string, unknown>)[key];
  return typeof nested === "boolean" ? nested : null;
}

function nestedNumber(value: unknown, key: string): number | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const nested = (value as Record<string, unknown>)[key];
  return typeof nested === "number" ? nested : null;
}

export function errorResult(error: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
  structuredContent: StructuredError;
} {
  const payload = structuredError(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export function structuredError(error: unknown): StructuredError {
  if (error instanceof AppError) {
    const code = error.code;
    const redacted = redactSecrets({
      message: redactText(error.message),
      hint: HINTS[code] ?? "Fix the inputs or config named in the message, then retry if retryable is true.",
      retryable: RETRYABLE.has(code) || error.details?.retryable === true,
      details: error.details ?? null,
    }) as Pick<StructuredError, "message" | "hint" | "retryable" | "details">;
    return {
      error: code,
      code,
      message: redacted.message,
      hint: redacted.hint,
      retryable: redacted.retryable,
      details: redacted.details,
    };
  }
  const message = redactText(error instanceof Error ? error.message : String(error));
  return {
    error: "internal_error",
    code: "internal_error",
    message,
    hint: "Retry if the failure looks transient. Do not retry writes without a fresh confirm.",
    retryable: false,
    details: null,
  };
}
