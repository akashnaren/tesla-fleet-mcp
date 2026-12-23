import { readFile } from "node:fs/promises";
import { Agent, fetch as undiciFetch } from "undici";
import { AppError } from "../types.js";
import { redactSecrets } from "../redact.js";

export interface TeslaRequest {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined> | undefined;
  body?: unknown;
  token: string;
  baseUrl: string;
  accept?: string | undefined;
}

export interface TeslaResponse {
  status: number;
  headers: Record<string, string>;
  data: unknown;
  binaryBase64?: string;
  contentType?: string;
}

export class TeslaHttp {
  private proxyAgent: Agent | undefined;
  private proxyAgentReady: Promise<void> | undefined;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly proxyOptions?: { caFile?: string; insecure?: boolean },
  ) {}

  async request(input: TeslaRequest, viaProxy = false): Promise<TeslaResponse> {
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

    const response = viaProxy
      ? await this.proxyFetch(url, init)
      : await this.fetchImpl(url, init);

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
        { status: response.status, body: redactSecrets(data) as Record<string, unknown> },
      );
    }

    return { status: response.status, headers: headerMap, data, contentType };
  }

  async ping(baseUrl: string, viaProxy = false): Promise<{ ok: boolean; status?: number; error?: string }> {
    try {
      const url = new URL("/healthz", `${baseUrl}/`);
      const response = viaProxy
        ? await this.proxyFetch(url, { method: "GET" })
        : await this.fetchImpl(url, { method: "GET" });
      return { ok: response.ok || response.status < 500, status: response.status };
    } catch (error) {
      try {
        const url = new URL("/", `${baseUrl}/`);
        const response = viaProxy
          ? await this.proxyFetch(url, { method: "GET" })
          : await this.fetchImpl(url, { method: "GET" });
        return { ok: true, status: response.status };
      } catch (inner) {
        return { ok: false, error: inner instanceof Error ? inner.message : String(error) };
      }
    }
  }

  private async proxyFetch(url: URL, init: RequestInit): Promise<Response> {
    await this.ensureProxyAgent();
    if (this.proxyAgent) {
      const proxyInit: {
        method?: string;
        headers?: RequestInit["headers"];
        body?: string;
        dispatcher: Agent;
      } = { dispatcher: this.proxyAgent };
      if (init.method) {
        proxyInit.method = init.method;
      }
      if (init.headers) {
        proxyInit.headers = init.headers;
      }
      if (typeof init.body === "string") {
        proxyInit.body = init.body;
      }
      return undiciFetch(url, proxyInit as never) as unknown as Promise<Response>;
    }
    return this.fetchImpl(url, init);
  }

  private async ensureProxyAgent(): Promise<void> {
    if (!this.proxyOptions) {
      return;
    }
    if (!this.proxyAgentReady) {
      this.proxyAgentReady = this.buildProxyAgent();
    }
    await this.proxyAgentReady;
  }

  private async buildProxyAgent(): Promise<void> {
    const insecure = this.proxyOptions?.insecure === true;
    const caFile = this.proxyOptions?.caFile;
    if (!insecure && !caFile) {
      return;
    }
    const ca = caFile ? await readFile(caFile) : undefined;
    this.proxyAgent = new Agent({
      connect: {
        rejectUnauthorized: !insecure,
        ...(ca ? { ca } : {}),
      },
    });
  }
}
