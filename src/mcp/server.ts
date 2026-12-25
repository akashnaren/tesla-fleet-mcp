import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import type { Runtime } from "../runtime.js";
import { registerTools } from "./register.js";
import { registerResourcesAndPrompts } from "./resources.js";

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {} };

export function createMcpServer(runtime: Runtime): McpServer {
  const server = new McpServer({
    name: "tesla-fleet",
    version: "1.2.0",
  });
  registerTools(server, runtime);
  registerResourcesAndPrompts(server, runtime);
  compactToolListings(server);
  return server;
}

function compactToolListings(server: McpServer): void {
  const registered = (
    server as unknown as {
      _registeredTools: Record<
        string,
        {
          description?: string;
          inputSchema?: unknown;
          annotations?: unknown;
          enabled: boolean;
        }
      >;
    }
  )._registeredTools;

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(registered)
      .filter(([, tool]) => tool.enabled)
      .map(([name, tool]) => ({
        name,
        description: tool.description,
        inputSchema: compactInputSchema(tool.inputSchema),
        annotations: tool.annotations,
      })),
  }));
}

function compactInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || typeof (schema as { parse?: unknown }).parse !== "function") {
    return { ...EMPTY_INPUT_SCHEMA };
  }
  const json = z.toJSONSchema(schema as z.ZodType, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}
