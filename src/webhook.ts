import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { fetchWithTimeout } from "./http-timeout.js";
import { AppError } from "./types.js";

const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata"]);

export type DnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export async function assertSafeWebhookUrl(
  raw: string,
  lookupImpl: DnsLookup = defaultLookup,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL must be an absolute https URL.");
  }
  if (url.protocol !== "https:") {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL must use https.");
  }
  if (url.username || url.password) {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL must not include credentials.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || BLOCKED_HOSTS.has(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL host is not allowed.");
  }
  const addresses = isIP(hostname) ? [{ address: hostname }] : await lookupImpl(hostname);
  if (addresses.length === 0) {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL host did not resolve.");
  }
  for (const entry of addresses) {
    if (isBlockedAddress(entry.address)) {
      throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL resolved to a blocked address.");
    }
  }
  return url;
}

export async function postSnapshotWebhook(
  url: URL,
  payload: unknown,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<void> {
  const response = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
    },
    timeoutMs,
    "webhook_timeout",
    "Snapshot webhook timed out.",
  );
  if (response.status >= 300 && response.status < 400) {
    throw new AppError("webhook_redirect", "Snapshot webhook redirects are not followed.", {
      status: response.status,
    });
  }
  if (!response.ok) {
    throw new AppError("webhook_http_error", `Snapshot webhook HTTP ${response.status}.`, {
      status: response.status,
    });
  }
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string }>> {
  return lookup(hostname, { all: true });
}

export function isBlockedAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "0.0.0.0") {
    return true;
  }
  if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true;
  }
  const mapped = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
  const parts = mapped.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0 || a === 255) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  return false;
}
