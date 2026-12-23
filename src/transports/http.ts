import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { logError, logInfo } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import type { Runtime } from "../runtime.js";
import { AppError } from "../types.js";

export async function startHttp(runtime: Runtime): Promise<Server> {
  if (!runtime.config.mcpAuthToken) {
    throw new AppError(
      "missing_mcp_auth_token",
      "MCP_AUTH_TOKEN is required when MCP_TRANSPORT=http so /mcp is not left unauthenticated.",
    );
  }

  const server = createServer((req, res) => {
    void handle(runtime, req, res);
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
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "tesla-fleet-mcp" }));
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
    return;
  }

  if (!authorized(req, runtime.config.mcpAuthToken)) {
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

  const body = await readJson(req);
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
  return Boolean(token && header === `Bearer ${token}`);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as unknown) : undefined;
}
