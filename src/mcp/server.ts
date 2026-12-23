import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Runtime } from "../runtime.js";
import { registerTools } from "./register.js";

export function createMcpServer(runtime: Runtime): McpServer {
  const server = new McpServer({
    name: "tesla-fleet",
    version: "1.0.0",
  });
  registerTools(server, runtime);
  return server;
}
