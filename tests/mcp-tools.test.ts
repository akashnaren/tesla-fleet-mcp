import { describe, expect, it } from "vitest";
import { COMMANDS, REQUIRED_COMMAND_NAMES } from "../src/mcp/commands.js";
import { REQUIRED_READ_TOOLS, REQUIRED_WORKFLOW_COMMAND_TOOLS } from "../src/mcp/register.js";
import { createMcpServer } from "../src/mcp/server.js";
import { createTestRuntime, defaultFleetHandler } from "./helpers.js";

describe("mcp tool catalog", () => {
  it("registers every required tool name", () => {
    const { runtime } = createTestRuntime(defaultFleetHandler);
    const server = createMcpServer(runtime);
    const registered = Object.keys(
      (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools ?? {},
    );
    for (const name of [...REQUIRED_READ_TOOLS, ...REQUIRED_WORKFLOW_COMMAND_TOOLS, ...REQUIRED_COMMAND_NAMES]) {
      expect(registered, `missing tool ${name}`).toContain(name);
    }
    expect(COMMANDS.map((command) => command.name).sort()).toEqual([...REQUIRED_COMMAND_NAMES].sort());
    expect(registered).toHaveLength(
      REQUIRED_READ_TOOLS.length + REQUIRED_WORKFLOW_COMMAND_TOOLS.length + REQUIRED_COMMAND_NAMES.length,
    );
  });
});
