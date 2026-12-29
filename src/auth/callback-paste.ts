import { AppError } from "../types.js";

export interface ParsedAuthorizationPaste {
  code: string;
  state?: string;
}

export function parseAuthorizationPaste(raw: string): ParsedAuthorizationPaste {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AppError("missing_oauth_code", "Paste an authorization code, callback URL, or callback query.");
  }
  if (looksLikeCallbackPaste(trimmed)) {
    return parseCallbackPaste(trimmed);
  }
  return { code: trimmed };
}

export function authorizationCodeFromPaste(raw: string, expectedState?: string): string {
  const trimmed = raw.trim();
  const parsed = parseAuthorizationPaste(raw);
  if (isCallbackUrlPaste(trimmed) && !parsed.state) {
    throw new AppError("oauth_state_required", "Pasted callback URL is missing state.");
  }
  if (parsed.state !== undefined) {
    if (!expectedState) {
      throw new AppError(
        "oauth_state_required",
        "Pasted callback includes state. Pass the state printed by auth url.",
      );
    }
    if (parsed.state !== expectedState) {
      throw new AppError("oauth_state_mismatch", "OAuth state did not match.");
    }
  }
  return parsed.code;
}

function looksLikeCallbackPaste(value: string): boolean {
  return (
    isCallbackUrlPaste(value) ||
    value.includes("?") ||
    value.includes("&") ||
    /(?:^|[?&])code=/.test(value)
  );
}

function isCallbackUrlPaste(value: string): boolean {
  return (
    value.includes("://") ||
    value.startsWith("//") ||
    /^[^\s/]+:\d+(?:\/|\?)/.test(value) ||
    /^[^\s/?#]+\/[^\s]*\?/.test(value)
  );
}

function parseCallbackPaste(value: string): ParsedAuthorizationPaste {
  const params = callbackSearchParams(value);
  const code = params.get("code")?.trim() ?? "";
  if (!code) {
    throw new AppError("missing_oauth_code", "Pasted callback is missing an authorization code.");
  }
  const states = params.getAll("state");
  if (states.length > 1) {
    throw new AppError("oauth_state_duplicate", "Pasted callback includes state more than once.");
  }
  const state = states[0];
  return state === undefined ? { code } : { code, state };
}

function callbackSearchParams(value: string): URLSearchParams {
  if (value.startsWith("?") || (!value.includes("://") && !value.startsWith("//") && !value.includes("/") && value.includes("="))) {
    return new URLSearchParams(value.startsWith("?") ? value.slice(1) : value);
  }
  const href = value.includes("://") ? value : value.startsWith("//") ? `http:${value}` : `http://${value}`;
  try {
    return new URL(href).searchParams;
  } catch {
    throw new AppError("invalid_oauth_callback", "Pasted callback URL could not be parsed.");
  }
}
