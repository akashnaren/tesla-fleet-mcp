const SECRET_KEY_PATTERN =
  /(access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|id_token|mcp_auth_token|password|pin|(^|[_-])code$)/i;

const REDACT_ALLOW_KEYS = new Set(["error_code"]);

const SECRET_VALUE_PATTERN =
  /\b(Bearer\s+[A-Za-z0-9._\-+=/]+|NA_[A-Za-z0-9]+|EU_[A-Za-z0-9]+|CN_[A-Za-z0-9]+)\b/g;

const SECRET_ASSIGNMENT_PATTERN =
  /\b(authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|id_token|mcp_auth_token)\b(\s*[:=]\s*)(["']?)([^&\s"',}]+)\3/gi;

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(SECRET_VALUE_PATTERN, "[REDACTED]");
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item));
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      output[key] = SECRET_KEY_PATTERN.test(key) && !REDACT_ALLOW_KEYS.has(key) ? "[REDACTED]" : redactSecrets(nested);
    }
    return output;
  }
  return value;
}

export function redactText(text: string): string {
  return text.replace(SECRET_VALUE_PATTERN, "[REDACTED]").replace(SECRET_ASSIGNMENT_PATTERN, "$1$2$3[REDACTED]$3");
}

export function redactError(error: unknown): string {
  if (error instanceof Error) {
    return redactText(`${error.message}${error.stack ? `\n${error.stack}` : ""}`);
  }
  return redactText(String(error));
}

export function containsSecret(value: unknown, secrets: readonly string[]): boolean {
  const haystack = JSON.stringify(value);
  return secrets.some((secret) => secret.length > 0 && haystack.includes(secret));
}
