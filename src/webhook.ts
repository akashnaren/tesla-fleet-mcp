import { lookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { fetchWithTimeout } from "./http-timeout.js";
import { AppError } from "./types.js";

const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata"]);

export type DnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export interface PinnedWebhookTarget {
  url: URL;
  hostname: string;
  address: string;
  family: 4 | 6;
}

export async function assertSafeWebhookUrl(
  raw: string,
  lookupImpl: DnsLookup = defaultLookup,
): Promise<URL> {
  return (await pinWebhookTarget(raw, lookupImpl)).url;
}

export async function pinWebhookTarget(
  raw: string,
  lookupImpl: DnsLookup = defaultLookup,
): Promise<PinnedWebhookTarget> {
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
  let addresses: Array<{ address: string }>;
  try {
    addresses = isIP(hostname) ? [{ address: hostname }] : await lookupImpl(hostname);
  } catch {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL host did not resolve.");
  }
  if (addresses.length === 0) {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL host did not resolve.");
  }
  for (const entry of addresses) {
    if (isBlockedAddress(entry.address)) {
      throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL resolved to a blocked address.");
    }
  }
  const chosen = addresses[0];
  if (!chosen) {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL host did not resolve.");
  }
  const family = isIP(chosen.address);
  if (family !== 4 && family !== 6) {
    throw new AppError("webhook_url_invalid", "TESLA_SNAPSHOT_WEBHOOK_URL resolved to an invalid address.");
  }
  return { url, hostname, address: chosen.address, family };
}

export async function postSnapshotWebhook(
  url: URL,
  payload: unknown,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  lookupImpl: DnsLookup = defaultLookup,
): Promise<void> {
  const pinned = await pinWebhookTarget(url.toString(), lookupImpl);
  const response =
    fetchImpl === globalThis.fetch
      ? await postPinnedWebhook(pinned, payload, timeoutMs)
      : await fetchWithTimeout(
          fetchImpl,
          pinned.url,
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

async function postPinnedWebhook(
  pinned: PinnedWebhookTarget,
  payload: unknown,
  timeoutMs: number,
): Promise<Response> {
  const body = JSON.stringify(payload);
  return await new Promise<Response>((resolve, reject) => {
    const req = https.request(
      {
        host: pinned.address,
        servername: pinned.hostname,
        port: pinned.url.port ? Number.parseInt(pinned.url.port, 10) : 443,
        path: `${pinned.url.pathname}${pinned.url.search}`,
        method: "POST",
        headers: {
          host: pinned.url.host,
          "content-type": "application/json",
          accept: "application/json",
          "content-length": Buffer.byteLength(body),
        },
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          clearTimeout(timer);
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === "string") {
              headers.set(key, value);
            } else if (Array.isArray(value)) {
              headers.set(key, value.join(", "));
            }
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 500,
              headers,
            }),
          );
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(new AppError("webhook_timeout", "Snapshot webhook timed out."));
    }, timeoutMs);
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.write(body);
    req.end();
  });
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string }>> {
  return lookup(hostname, { all: true });
}

export function isBlockedAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "0.0.0.0" || normalized === "::") {
    return true;
  }
  if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true;
  }
  const mapped = ipv4FromMapped(normalized) ?? normalized;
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

function ipv4FromMapped(address: string): string | undefined {
  const dotted = address.match(/(?:^|:)ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted?.[1]) {
    return dotted[1];
  }
  const hex = address.match(/(?:^|:)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex?.[1] || !hex[2]) {
    return undefined;
  }
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  if (!Number.isInteger(hi) || !Number.isInteger(lo)) {
    return undefined;
  }
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}
