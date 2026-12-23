import { describe, expect, it } from "vitest";
import { loadMcpClients, matchMcpClient, tokensEqual } from "../src/auth/mcp-clients.js";
import { effectiveSafety, runWithClient } from "../src/client-context.js";
import { loadConfig } from "../src/config.js";
import { testEnv } from "./helpers.js";

describe("per-client MCP tokens", () => {
  it("loads MCP_AUTH_TOKEN fallback and MCP_AUTH_TOKENS profiles", () => {
    const clients = loadMcpClients(
      testEnv({
        MCP_AUTH_TOKEN: "fallback-token-16",
        MCP_AUTH_TOKENS: JSON.stringify([
          {
            id: "family-phone",
            token: "family-token-value",
            default_vehicle: "5YJ3E1EA0MF000001",
            read_only: true,
          },
        ]),
      }),
    );
    expect(clients.map((client) => client.id)).toEqual(["default", "family-phone"]);
    expect(clients[1]?.defaultVehicle).toBe("5YJ3E1EA0MF000001");
    expect(matchMcpClient("family-token-value", clients)?.id).toBe("family-phone");
    expect(matchMcpClient("fallback-token-16", clients)?.id).toBe("default");
    expect(matchMcpClient("wrong-token-value", clients)).toBeUndefined();
    expect(tokensEqual("family-token-value", "family-token-value")).toBe(true);
    expect(tokensEqual("family-token-value", "owner-token-value1")).toBe(false);
  });

  it("lets a per-token sensitive flag govern that client without bypassing global read-only", () => {
    const config = loadConfig(testEnv({ TESLA_ALLOW_SENSITIVE_COMMANDS: "0" }));
    const client = {
      id: "owner-laptop",
      token: "owner-token-value1",
      defaultVehicle: undefined,
      readOnly: undefined,
      allowSensitiveCommands: true,
      allowedVehicles: undefined,
    };
    expect(runWithClient(client, () => effectiveSafety(config))).toEqual({
      readOnly: false,
      allowSensitiveCommands: true,
    });

    const locked = loadConfig(testEnv({ TESLA_READ_ONLY: "1", TESLA_ALLOW_SENSITIVE_COMMANDS: "1" }));
    expect(runWithClient(client, () => effectiveSafety(locked)).readOnly).toBe(true);
  });
});
