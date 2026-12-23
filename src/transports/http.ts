import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { logError, logInfo } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import type { Runtime } from "../runtime.js";
import { AppError } from "../types.js";

const MAX_BODY_BYTES = 1_000_000;
const AUTH_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

interface FailureBucket {
  count: number;
  resetAt: number;
}

const authFailures = new Map<string, FailureBucket>();

export async function startHttp(runtime: Runtime): Promise<Server> {
  if (!runtime.config.mcpAuthToken) {
    throw new AppError(
      "missing_mcp_auth_token",
      "MCP_AUTH_TOKEN is required when MCP_TRANSPORT=http so /mcp is not left unauthenticated.",
    );
  }
  if (runtime.config.mcpAuthToken.length < 16) {
    throw new AppError(
      "short_mcp_auth_token",
      "MCP_AUTH_TOKEN must be at least 16 characters when MCP_TRANSPORT=http.",
    );
  }

  const server = createServer((req, res) => {
    void handle(runtime, req, res).catch((error: unknown) => {
      logError(`MCP HTTP error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(runtime.config.port, "0.0.0.0", () => resolve());
  });
  const address = server.address();
  const port = address && typeof address !== "string" ? address.port : runtime.config.port;
  logInfo(`tesla-fleet MCP Streamable HTTP listening on port ${port}`);
  return server;
}

async function handle(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_request" }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "tesla-fleet-mcp" }));
    return;
  }

  if (!hostAllowed(req, runtime.config.mcpAllowedOrigins)) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden_host" }));
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
    return;
  }

  const ip = clientIp(req);
  if (isRateLimited(ip)) {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "rate_limited" }));
    return;
  }

  if (!authorized(req, runtime.config.mcpAuthToken)) {
    recordAuthFailure(ip);
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  if (req.method === "GET" || req.method === "DELETE") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      }),
    );
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  let body: unknown;
  try {
    body = await readJson(req);
  } catch (error) {
    if (error instanceof AppError && error.code === "payload_too_large") {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "payload_too_large" }));
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_json" }));
    return;
  }

  const mcp = createMcpServer(runtime);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
  } catch (error) {
    logError(`MCP HTTP error: ${error instanceof Error ? error.message : String(error)}`);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
    }
  }
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  const header = req.headers.authorization;
  if (!token || !header?.startsWith("Bearer ")) {
    return false;
  }
  return tokensEqual(header.slice("Bearer ".length), token);
}

function tokensEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function hostAllowed(req: IncomingMessage, allowedOrigins: string[]): boolean {
  const hostHeader = req.headers.host;
  if (!hostHeader) {
    return false;
  }
  const hostname = hostnameOf(hostHeader);
  const allowedHosts = new Set(LOCAL_HOSTS);
  for (const origin of allowedOrigins) {
    allowedHosts.add(hostnameOf(origin));
  }
  if (!allowedHosts.has(hostname)) {
    return false;
  }

  const origin = req.headers.origin;
  if (!origin) {
    return true;
  }
  try {
    const originHost = hostnameOf(new URL(origin).host);
    return allowedHosts.has(originHost);
  } catch {
    return false;
  }
}

function hostnameOf(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  try {
    if (trimmed.includes("://")) {
      return new URL(trimmed).hostname;
    }
  } catch {
    return trimmed;
  }
  return trimmed.split(":")[0] ?? trimmed;
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

function isRateLimited(ip: string): boolean {
  const bucket = authFailures.get(ip);
  if (!bucket) {
    return false;
  }
  if (Date.now() > bucket.resetAt) {
    authFailures.delete(ip);
    return false;
  }
  return bucket.count >= AUTH_FAILURE_LIMIT;
}

function recordAuthFailure(ip: string): void {
  const now = Date.now();
  const bucket = authFailures.get(ip);
  if (!bucket || now > bucket.resetAt) {
    authFailures.set(ip, { count: 1, resetAt: now + AUTH_FAILURE_WINDOW_MS });
    return;
  }
  bucket.count += 1;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new AppError("payload_too_large", "Request body exceeds 1 MB.");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new AppError("invalid_json", "Request body is not valid JSON.");
  }
}

export function resetAuthRateLimiter(): void {
  authFailures.clear();
}
