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

  it("parses the per-token allow_energy opt-in", () => {
    const clients = loadMcpClients(
      testEnv({
        MCP_AUTH_TOKENS: JSON.stringify([
          {
            id: "owner-energy",
            token: "energy-token-value",
            allowed_vehicles: ["5YJ3E1EA0MF000001"],
            allow_energy: true,
          },
        ]),
      }),
    );
    expect(clients[0]?.allowEnergy).toBe(true);
    expect(clients[0]?.allowedVehicles).toEqual(["5YJ3E1EA0MF000001"]);
  });

  it("lets a per-token sensitive flag restrict that client without widening global sensitive access", () => {
    const closed = loadConfig(testEnv({ TESLA_ALLOW_SENSITIVE_COMMANDS: "0" }));
    const client = {
      id: "owner-laptop",
      token: "owner-token-value1",
      defaultVehicle: undefined,
      readOnly: undefined,
      allowSensitiveCommands: true,
      allowedVehicles: undefined,
      allowEnergy: undefined,
      blockedCommands: undefined,
    };
    expect(runWithClient(client, () => effectiveSafety(closed))).toEqual({
      readOnly: false,
      allowSensitiveCommands: false,
      blockedCommands: [],
    });

    const open = loadConfig(testEnv({ TESLA_ALLOW_SENSITIVE_COMMANDS: "1" }));
    expect(runWithClient(client, () => effectiveSafety(open)).allowSensitiveCommands).toBe(true);
    expect(
      runWithClient({ ...client, allowSensitiveCommands: false }, () => effectiveSafety(open)).allowSensitiveCommands,
    ).toBe(false);

    const locked = loadConfig(testEnv({ TESLA_READ_ONLY: "1", TESLA_ALLOW_SENSITIVE_COMMANDS: "1" }));
    expect(runWithClient(client, () => effectiveSafety(locked)).readOnly).toBe(true);
  });

  it("refuses to start when allowed_vehicles is present but invalid", () => {
    expect(() =>
      loadMcpClients(
        testEnv({
          MCP_AUTH_TOKENS: JSON.stringify([
            { id: "family-phone", token: "family-token-value", allowed_vehicles: "5YJ3E1EA0MF000001" },
          ]),
        }),
      ),
    ).toThrow(/allowed_vehicles/);
    expect(() =>
      loadMcpClients(
        testEnv({
          MCP_AUTH_TOKENS: JSON.stringify([{ id: "family-phone", token: "family-token-value", allowed_vehicles: [""] }]),
        }),
      ),
    ).toThrow(/allowed_vehicles/);
  });

  it("parses per-client blocked_commands and rejects invalid values", () => {
    const clients = loadMcpClients(
      testEnv({
        MCP_AUTH_TOKENS: JSON.stringify([
          {
            id: "family-phone",
            token: "family-token-value",
            blocked_commands: [" Actuate_Trunk ", "remote_start_drive"],
          },
        ]),
      }),
    );
    expect(clients[0]?.blockedCommands).toEqual(["actuate_trunk", "remote_start_drive"]);
    expect(() =>
      loadMcpClients(
        testEnv({
          MCP_AUTH_TOKENS: JSON.stringify([
            { id: "family-phone", token: "family-token-value", blocked_commands: [1] },
          ]),
        }),
      ),
    ).toThrow(/blocked_commands/);
  });

  it("refuses unknown per-client profile keys", () => {
    expect(() =>
      loadMcpClients(
        testEnv({
          MCP_AUTH_TOKENS: JSON.stringify([
            { id: "family-phone", token: "family-token-value", allowed_vehicle: ["5YJ3E1EA0MF000001"] },
          ]),
        }),
      ),
    ).toThrow(/allowed_vehicle/);
  });
});
