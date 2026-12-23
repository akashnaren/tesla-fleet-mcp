import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { assertHttpAuthConfigured, matchMcpClient } from "../auth/mcp-clients.js";
import { runWithClient } from "../client-context.js";
import { logError, logInfo } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import type { Runtime } from "../runtime.js";
import { AppError, type McpClientProfile } from "../types.js";

const MAX_BODY_BYTES = 1_000_000;
const AUTH_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

interface FailureBucket {
  count: number;
  resetAt: number;
}

interface SessionRecord {
  clientId: string;
  transport: StreamableHTTPServerTransport;
  close: () => Promise<void>;
  lastActiveAt: number;
  inFlight: number;
}

const authFailures = new Map<string, FailureBucket>();

export async function startHttp(runtime: Runtime): Promise<Server> {
  const clients = configuredClients(runtime);
  assertHttpAuthConfigured(clients, runtime.config.mcpAuthToken);

  const sessions = new Map<string, SessionRecord>();
  const server = createServer((req, res) => {
    void handle(runtime, clients, sessions, req, res).catch((error: unknown) => {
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
  const sweepMs = Math.min(runtime.config.mcpSessionIdleTtlMs, 30_000);
  const sweeper = setInterval(() => {
    void expireIdleSessions(sessions, runtime.config.mcpSessionIdleTtlMs);
  }, sweepMs);
  sweeper.unref();
  server.on("close", () => {
    clearInterval(sweeper);
    for (const session of sessions.values()) {
      void session.close();
    }
    sessions.clear();
  });
  return server;
}

async function handle(
  runtime: Runtime,
  clients: McpClientProfile[],
  sessions: Map<string, SessionRecord>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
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

  const ip = clientIp(req, runtime.config.mcpTrustProxy);
  if (isRateLimited(ip)) {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "rate_limited" }));
    return;
  }

  const client = authenticate(req, clients);
  if (!client) {
    recordAuthFailure(ip);
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  await expireIdleSessions(sessions, runtime.config.mcpSessionIdleTtlMs);

  if (req.method === "DELETE") {
    await closeOwnedSession(sessions, client, req, res);
    return;
  }

  if (req.method === "GET") {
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

  const sessionHeader = headerValue(req.headers["mcp-session-id"]);
  if (!sessionHeader && !isInitializeRequest(body)) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: Session ID required" },
        id: null,
      }),
    );
    return;
  }

  if (sessionHeader) {
    const session = sessions.get(sessionHeader);
    if (!session || session.clientId !== client.id) {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    await withSessionRequest(session, async () => {
      await runWithClient(client, async () => {
        await session.transport.handleRequest(req, res, body);
      });
    });
    return;
  }

  if (
    !(await ensureSessionCapacity(
      sessions,
      runtime.config.mcpSessionMax,
      runtime.config.mcpSessionIdleTtlMs,
      client.id,
    ))
  ) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "session_limit" }));
    return;
  }

  const mcp = createMcpServer(runtime);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
    onsessioninitialized: (sessionId) => {
      sessions.set(sessionId, {
        clientId: client.id,
        transport,
        lastActiveAt: Date.now(),
        inFlight: 0,
        close: async () => {
          await transport.close();
          await mcp.close();
        },
      });
      logInfo(`MCP client '${client.id}' opened a session`);
    },
    onsessionclosed: (sessionId) => {
      sessions.delete(sessionId);
    },
  });

  try {
    await mcp.connect(transport);
    const created = () => (transport.sessionId ? sessions.get(transport.sessionId) : undefined);
    const session = created();
    if (session) {
      await withSessionRequest(session, async () => {
        await runWithClient(client, async () => {
          await transport.handleRequest(req, res, body);
        });
      });
    } else {
      await runWithClient(client, async () => {
        await transport.handleRequest(req, res, body);
      });
      const initialized = created();
      if (initialized) {
        initialized.lastActiveAt = Date.now();
      }
    }
    res.on("close", () => {
      if (!transport.sessionId) {
        void transport.close();
        void mcp.close();
      }
    });
  } catch (error) {
    logError(`MCP HTTP error: ${error instanceof Error ? error.message : String(error)}`);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
    }
  }
}

function configuredClients(runtime: Runtime): McpClientProfile[] {
  if (runtime.config.mcpAuthTokens.length > 0) {
    return runtime.config.mcpAuthTokens;
  }
  if (runtime.config.mcpAuthToken) {
    return [
      {
        id: "default",
        token: runtime.config.mcpAuthToken,
        defaultVehicle: undefined,
        readOnly: undefined,
        allowSensitiveCommands: undefined,
        allowedVehicles: undefined,
        allowEnergy: undefined,
        blockedCommands: undefined,
      },
    ];
  }
  return [];
}

function authenticate(req: IncomingMessage, clients: McpClientProfile[]): McpClientProfile | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return undefined;
  }
  return matchMcpClient(header.slice("Bearer ".length), clients);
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

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const cf = headerValue(req.headers["cf-connecting-ip"]);
    if (cf) {
      return cf;
    }
    const fly = headerValue(req.headers["fly-client-ip"]);
    if (fly) {
      return fly;
    }
    const forwarded = headerValue(req.headers["x-forwarded-for"]);
    if (forwarded) {
      return forwarded.split(",")[0]?.trim() || forwarded;
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

function isInitializeRequest(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && "method" in body && (body as { method?: unknown }).method === "initialize");
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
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

async function closeOwnedSession(
  sessions: Map<string, SessionRecord>,
  client: McpClientProfile,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const sessionHeader = headerValue(req.headers["mcp-session-id"]);
  if (!sessionHeader) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: Session ID required" },
        id: null,
      }),
    );
    return;
  }
  const session = sessions.get(sessionHeader);
  if (!session || session.clientId !== client.id) {
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  sessions.delete(sessionHeader);
  await session.close();
  if (!res.headersSent) {
    res.writeHead(200);
    res.end();
  }
}

async function withSessionRequest(session: SessionRecord, fn: () => Promise<void>): Promise<void> {
  session.inFlight += 1;
  session.lastActiveAt = Date.now();
  try {
    await fn();
  } finally {
    session.inFlight = Math.max(0, session.inFlight - 1);
    session.lastActiveAt = Date.now();
  }
}

async function expireIdleSessions(sessions: Map<string, SessionRecord>, idleTtlMs: number): Promise<void> {
  const now = Date.now();
  for (const [sessionId, session] of sessions) {
    if (session.inFlight === 0 && now - session.lastActiveAt >= idleTtlMs) {
      sessions.delete(sessionId);
      await session.close();
    }
  }
}

async function ensureSessionCapacity(
  sessions: Map<string, SessionRecord>,
  maxSessions: number,
  idleTtlMs: number,
  clientId: string,
): Promise<boolean> {
  await expireIdleSessions(sessions, idleTtlMs);
  const ownSessions = () => [...sessions.entries()].filter(([, session]) => session.clientId === clientId);
  while (ownSessions().length >= maxSessions || sessions.size >= maxSessions) {
    const evictable = ownSessions()
      .filter(([, session]) => session.inFlight === 0)
      .sort((left, right) => left[1].lastActiveAt - right[1].lastActiveAt)[0];
    if (!evictable) {
      return false;
    }
    sessions.delete(evictable[0]);
    await evictable[1].close();
  }
  return true;
}
