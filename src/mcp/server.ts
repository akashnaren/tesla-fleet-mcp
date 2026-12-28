import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import type { Runtime } from "../runtime.js";
import { registerTools } from "./register.js";
import { registerResourcesAndPrompts } from "./resources.js";
import type { ToolAnnotations } from "./tool-metadata.js";

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {} };

export function createMcpServer(runtime: Runtime): McpServer {
  const server = new McpServer({
    name: "tesla-fleet",
    version: "1.5.0",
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
          annotations?: ToolAnnotations;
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
        annotations: compactAnnotations(tool.annotations),
      })),
  }));
}

// Omitted hints keep their spec defaults, and destructive/idempotent hints mean nothing on read-only tools.
function compactAnnotations(annotations: ToolAnnotations | undefined): Partial<ToolAnnotations> | undefined {
  if (!annotations) {
    return undefined;
  }
  if (annotations.readOnlyHint) {
    return {
      readOnlyHint: true,
      ...(annotations.openWorldHint === false ? { openWorldHint: false } : {}),
    };
  }
  return {
    readOnlyHint: false,
    destructiveHint: annotations.destructiveHint,
    ...(annotations.idempotentHint ? { idempotentHint: true } : {}),
    ...(annotations.openWorldHint === false ? { openWorldHint: false } : {}),
  };
}

// z.int() emits the safe-integer limits as bounds, which say nothing a client can use.
function dropSafeIntegerBounds(key: string, value: unknown): unknown {
  return (key === "minimum" || key === "maximum") && typeof value === "number" && Math.abs(value) === Number.MAX_SAFE_INTEGER
    ? undefined
    : value;
}

function compactInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || typeof (schema as { parse?: unknown }).parse !== "function") {
    return { ...EMPTY_INPUT_SCHEMA };
  }
  const json = z.toJSONSchema(schema as z.ZodType, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  const compacted = JSON.parse(JSON.stringify(json, dropSafeIntegerBounds)) as Record<string, unknown>;
  const properties = compacted.properties;
  if (properties && typeof properties === "object" && "vehicle" in properties && "vin" in properties) {
    delete (properties as Record<string, unknown>).vin;
  }
  return compacted;
}
