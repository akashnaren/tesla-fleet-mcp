import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { DEFAULT_HTTP_TIMEOUT_MS, fetchWithTimeout } from "../http-timeout.js";
import { redactSecrets } from "../redact.js";
import { GET_RETRY_ATTEMPTS, isTransientHttpStatus, retryDelayMs, sleep } from "../retry.js";
import { AppError } from "../types.js";

export interface TeslaRequest {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined> | undefined;
  body?: unknown;
  token: string;
  baseUrl: string;
  accept?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface TeslaResponse {
  status: number;
  headers: Record<string, string>;
  data: unknown;
  binaryBase64?: string;
  contentType?: string;
}

const KEEP_ALIVE_OPTIONS = {
  keepAlive: true,
  keepAliveMsecs: 1_000,
  maxSockets: 16,
  maxFreeSockets: 8,
  timeout: 30_000,
  scheduling: "lifo" as const,
};

const PROXY_TIMEOUT_MESSAGE = "Tesla proxy request timed out.";

export class TeslaHttp {
  private proxyAgent: https.Agent | undefined;
  private proxyAgentReady: Promise<void> | undefined;
  private readonly usingDefaultFetch: boolean;
  private readonly upstreamHttpsAgent = new https.Agent(KEEP_ALIVE_OPTIONS);
  private readonly upstreamHttpAgent = new http.Agent(KEEP_ALIVE_OPTIONS);

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly proxyOptions?: { caFile?: string; insecure?: boolean },
    private readonly timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  ) {
    this.usingDefaultFetch = fetchImpl === fetch;
  }

  close(): void {
    this.proxyAgent?.destroy();
    this.proxyAgent = undefined;
    this.proxyAgentReady = undefined;
    this.upstreamHttpsAgent.destroy();
    this.upstreamHttpAgent.destroy();
  }

  proxyAgentConfig(): { keepAlive: boolean; maxSockets: number; keepAliveMsecs: number } | undefined {
    if (!this.proxyAgent) {
      return undefined;
    }
    return {
      keepAlive: KEEP_ALIVE_OPTIONS.keepAlive,
      maxSockets: this.proxyAgent.maxSockets,
      keepAliveMsecs: KEEP_ALIVE_OPTIONS.keepAliveMsecs,
    };
  }

  async request(input: TeslaRequest, viaProxy = false): Promise<TeslaResponse> {
    const attempts = input.method === "GET" ? GET_RETRY_ATTEMPTS : 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.requestOnce(input, viaProxy);
      } catch (error) {
        lastError = error;
        if (attempt >= attempts - 1 || !isRetryableReadError(error)) {
          throw mapTransportError(error);
        }
        const retryAfterMs =
          error instanceof AppError && typeof error.details?.retry_after_ms === "number"
            ? error.details.retry_after_ms
            : undefined;
        await sleep(retryDelayMs(attempt, retryAfterMs));
      }
    }
    throw mapTransportError(lastError);
  }

  private async requestOnce(input: TeslaRequest, viaProxy: boolean): Promise<TeslaResponse> {
    const url = new URL(input.path, `${input.baseUrl}/`);
    if (input.query) {
      for (const [key, value] of Object.entries(input.query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${input.token}`,
      Accept: input.accept ?? "application/json",
    };
    const init: RequestInit = { method: input.method, headers };
    if (input.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(input.body);
    }

    const timeoutMs = input.timeoutMs ?? this.timeoutMs;
    const response = viaProxy
      ? await this.proxyFetch(url, init, timeoutMs)
      : await this.upstreamFetch(url, init, `Tesla API request timed out for ${input.method} ${input.path}`, timeoutMs);

    const contentType = response.headers.get("content-type") ?? "";
    const headerMap: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headerMap[key] = value;
    });

    if (contentType.includes("application/pdf") || contentType.includes("octet-stream")) {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!response.ok) {
        throw new AppError("tesla_http_error", `Tesla API HTTP ${response.status} for ${input.path}`);
      }
      return {
        status: response.status,
        headers: headerMap,
        data: { content_type: contentType, bytes: buffer.length },
        binaryBase64: buffer.toString("base64"),
        contentType,
      };
    }

    const text = await response.text();
    let data: unknown = text;
    if (text) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        data = { raw: text };
      }
    } else {
      data = {};
    }

    if (!response.ok) {
      throw new AppError(
        "tesla_http_error",
        `Tesla API HTTP ${response.status} for ${input.method} ${input.path}`,
        {
          status: response.status,
          body: redactSecrets(data) as Record<string, unknown>,
          retry_after_ms: response.status === 429 ? rateLimitDelayMs(headerMap) : retryAfterMs(headerMap["retry-after"]),
        },
      );
    }

    return { status: response.status, headers: headerMap, data, contentType };
  }

  async ping(baseUrl: string, viaProxy = false): Promise<{ ok: boolean; status?: number; error?: string }> {
    try {
      const url = new URL("/healthz", `${baseUrl}/`);
      const response = viaProxy
        ? await this.proxyFetch(url, { method: "GET" })
        : await this.upstreamFetch(url, { method: "GET" }, "Tesla API health check timed out.");
      // tesla-http-proxy has no /healthz; HTTP 403 still proves TLS reachability.
      return { ok: response.ok || response.status === 403 || response.status < 500, status: response.status };
    } catch (error) {
      try {
        const url = new URL("/", `${baseUrl}/`);
        const response = viaProxy
          ? await this.proxyFetch(url, { method: "GET" })
          : await this.upstreamFetch(url, { method: "GET" }, "Tesla API health check timed out.");
        return { ok: true, status: response.status };
      } catch (inner) {
        return { ok: false, error: inner instanceof Error ? inner.message : String(error) };
      }
    }
  }

  private async upstreamFetch(url: URL, init: RequestInit, timeoutMessage: string, timeoutMs = this.timeoutMs): Promise<Response> {
    if (!this.usingDefaultFetch) {
      return fetchWithTimeout(this.fetchImpl, url, init, timeoutMs, "tesla_timeout", timeoutMessage);
    }
    const agent = url.protocol === "http:" ? this.upstreamHttpAgent : this.upstreamHttpsAgent;
    return nodeRequest(url, init, agent, timeoutMs, timeoutMessage);
  }

  private async proxyFetch(url: URL, init: RequestInit, timeoutMs = this.timeoutMs): Promise<Response> {
    if (!this.usingDefaultFetch) {
      return fetchWithTimeout(
        this.fetchImpl,
        url,
        init,
        timeoutMs,
        "tesla_timeout",
        PROXY_TIMEOUT_MESSAGE,
      );
    }
    await this.ensureProxyAgent();
    const agent = url.protocol === "http:" ? this.upstreamHttpAgent : this.proxyAgent;
    return nodeRequest(url, init, agent, timeoutMs, PROXY_TIMEOUT_MESSAGE);
  }

  private async ensureProxyAgent(): Promise<void> {
    if (!this.proxyAgentReady) {
      this.proxyAgentReady = this.buildProxyAgent();
    }
    await this.proxyAgentReady;
  }

  private async buildProxyAgent(): Promise<void> {
    const insecure = this.proxyOptions?.insecure === true;
    const caFile = this.proxyOptions?.caFile;
    const ca = caFile ? await readFile(caFile) : undefined;
    this.proxyAgent = new https.Agent({
      ...KEEP_ALIVE_OPTIONS,
      rejectUnauthorized: !insecure,
      ...(ca ? { ca } : {}),
    });
  }
}

function nodeRequest(
  url: URL,
  init: RequestInit,
  agent: http.Agent | https.Agent | undefined,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<Response> {
  const transport = url.protocol === "http:" ? http : https;
  const headers = headersToRecord(init.headers);
  const body = typeof init.body === "string" ? init.body : undefined;

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const req = transport.request(
      url,
      {
        method: init.method ?? "GET",
        headers,
        ...(agent ? { agent } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === "string") {
              responseHeaders.set(key, value);
            } else if (Array.isArray(value)) {
              responseHeaders.set(key, value.join(", "));
            }
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 500,
              headers: responseHeaders,
            }),
          );
        });
        res.on("error", fail);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      fail(new AppError("tesla_timeout", timeoutMessage));
    }, timeoutMs);
    req.on("error", fail);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function retryAfterMs(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) {
    return undefined;
  }
  const seconds = Number.parseInt(value, 10);
  if (Number.isFinite(seconds) && String(seconds) === value.trim()) {
    return Math.max(0, seconds * 1000);
  }
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - now);
  }
  return undefined;
}

function rateLimitDelayMs(headers: Record<string, string>, now = Date.now()): number | undefined {
  const delays = [retryAfterMs(headers["retry-after"], now)];
  for (const [name, value] of Object.entries(headers)) {
    if (/^ratelimit-(?:.+-)?reset$/i.test(name)) {
      delays.push(resetDelayMs(value, now));
    }
  }
  const known = delays.filter((delay) => delay !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
}

// Reset is normally seconds from now; a value this large can only be an epoch timestamp.
function resetDelayMs(value: string, now: number): number | undefined {
  const seconds = Number(value.trim() || Number.NaN);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  return Math.ceil(seconds > 1_000_000_000 ? Math.max(0, seconds * 1000 - now) : seconds * 1000);
}

function isRetryableReadError(error: unknown): boolean {
  if (error instanceof AppError) {
    if (error.code === "tesla_timeout") {
      return false;
    }
    const status = error.details?.status;
    return typeof status === "number" && isTransientHttpStatus(status);
  }
  return isNetworkError(error);
}

function isNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  if (["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("fetch failed") || message.includes("network") || message.includes("socket");
}

function mapTransportError(error: unknown): unknown {
  if (error instanceof AppError) {
    return error;
  }
  if (isNetworkError(error)) {
    return new AppError("tesla_unreachable", "Tesla API or command proxy is unreachable.");
  }
  return error;
}

function headersToRecord(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) {
    return {};
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      output[key] = value;
    }
  }
  return output;
}
