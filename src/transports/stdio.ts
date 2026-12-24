import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { logInfo } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import type { Runtime } from "../runtime.js";

export async function startStdio(runtime: Runtime): Promise<McpServer> {
  const server = createMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logInfo("tesla-fleet MCP server listening on stdio");
  return server;
}
