import { describe, expect, it } from "vitest";
import { loadMcpClients } from "../src/auth/mcp-clients.js";
import { effectiveSafety, runWithClient } from "../src/client-context.js";
import { configHealth, loadConfig } from "../src/config.js";
import { assertSafeToExecute, safetyLevelFor } from "../src/safety.js";
import { AppError } from "../src/types.js";
import { testEnv } from "./helpers.js";

describe("safety gates", () => {
  it("allows reads without confirmation", () => {
    const config = loadConfig(testEnv());
    expect(() => assertSafeToExecute(config, "list_vehicles", "read", undefined)).not.toThrow();
  });

  it("requires confirm: true for normal commands", () => {
    const config = loadConfig(testEnv());
    expect(() => assertSafeToExecute(config, "charge_start", "command", undefined)).toThrow(AppError);
    expect(() => assertSafeToExecute(config, "charge_start", "command", true)).not.toThrow();
  });

  it("blocks sensitive commands unless allowed and confirmed", () => {
    const blocked = loadConfig(testEnv());
    expect(safetyLevelFor("door_unlock", "write")).toBe("sensitive");
    expect(() => assertSafeToExecute(blocked, "door_unlock", "sensitive", true)).toThrow(/TESLA_ALLOW_SENSITIVE_COMMANDS/);

    const allowed = loadConfig(testEnv({ TESLA_ALLOW_SENSITIVE_COMMANDS: "1" }));
    expect(() => assertSafeToExecute(allowed, "door_unlock", "sensitive", false)).toThrow(/confirm: true/);
    expect(() => assertSafeToExecute(allowed, "erase_user_data", "sensitive", true)).not.toThrow();
  });

  it("hard-blocks writes in read-only mode", () => {
    const config = loadConfig(testEnv({ TESLA_READ_ONLY: "1", TESLA_ALLOW_SENSITIVE_COMMANDS: "1" }));
    expect(() => assertSafeToExecute(config, "door_lock", "command", true)).toThrow(/TESLA_READ_ONLY/);
    expect(() => assertSafeToExecute(config, "door_unlock", "sensitive", true)).toThrow(/TESLA_READ_ONLY/);
  });

  it("treats expanded high-impact commands as sensitive", () => {
    const blocked = loadConfig(testEnv());
    const allowed = loadConfig(testEnv({ TESLA_ALLOW_SENSITIVE_COMMANDS: "1" }));
    const sensitive = [
      "trigger_homelink",
      "set_pin_to_drive",
      "reset_pin_to_drive_pin",
      "clear_pin_to_drive_admin",
      "set_valet_mode",
      "reset_valet_pin",
      "speed_limit_activate",
      "speed_limit_deactivate",
      "speed_limit_set_limit",
      "speed_limit_clear_pin",
      "charge_port_door_open",
    ];
    for (const name of sensitive) {
      expect(safetyLevelFor(name, "write")).toBe("sensitive");
      expect(() => assertSafeToExecute(blocked, name, "sensitive", true)).toThrow(/TESLA_ALLOW_SENSITIVE_COMMANDS/);
      expect(() => assertSafeToExecute(allowed, name, "sensitive", true)).not.toThrow();
    }

    expect(safetyLevelFor("sun_roof_control", "write", { state: "vent" })).toBe("sensitive");
    expect(safetyLevelFor("sun_roof_control", "write", { state: "close" })).toBe("command");
    expect(safetyLevelFor("set_sentry_mode", "write", { on: false })).toBe("sensitive");
    expect(safetyLevelFor("set_sentry_mode", "write", { on: true })).toBe("command");
    expect(() =>
      assertSafeToExecute(blocked, "sun_roof_control", safetyLevelFor("sun_roof_control", "write", { state: "vent" }), true),
    ).toThrow(/TESLA_ALLOW_SENSITIVE_COMMANDS/);
    expect(() =>
      assertSafeToExecute(blocked, "set_sentry_mode", safetyLevelFor("set_sentry_mode", "write", { on: false }), true),
    ).toThrow(/TESLA_ALLOW_SENSITIVE_COMMANDS/);
  });
});

describe("command denylist", () => {
  it("normalizes TESLA_BLOCKED_COMMANDS and reports it in config health", () => {
    const config = loadConfig(
      testEnv({ TESLA_BLOCKED_COMMANDS: " Actuate_Trunk , REMOTE_START_DRIVE " }),
    );
    expect(config.blockedCommands).toEqual(["actuate_trunk", "remote_start_drive"]);
    expect(configHealth(config).blocked_commands).toEqual(["actuate_trunk", "remote_start_drive"]);
  });

  it("rejects actuate_trunk and remote_start_drive even when writes, sensitive commands, and confirm are allowed", () => {
    const config = loadConfig(
      testEnv({
        TESLA_READ_ONLY: "0",
        TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
        TESLA_BLOCKED_COMMANDS: "actuate_trunk,remote_start_drive",
      }),
    );
    expect(() => assertSafeToExecute(config, "actuate_trunk", "sensitive", true)).toThrow(AppError);
    expect(() => assertSafeToExecute(config, "actuate_trunk", "sensitive", true)).toThrow(/command_blocked|blocked/);
    try {
      assertSafeToExecute(config, "actuate_trunk", "sensitive", true);
    } catch (error) {
      expect(error).toMatchObject({ code: "command_blocked" });
    }
    try {
      assertSafeToExecute(config, "REMOTE_START_DRIVE", "sensitive", true);
    } catch (error) {
      expect(error).toMatchObject({ code: "command_blocked" });
    }
    expect(() => assertSafeToExecute(config, "door_unlock", "sensitive", true)).not.toThrow();
  });

  it("unions per-client blocked_commands with the global denylist", () => {
    const config = loadConfig(
      testEnv({
        TESLA_READ_ONLY: "0",
        TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
        TESLA_BLOCKED_COMMANDS: "actuate_trunk",
        MCP_AUTH_TOKENS: JSON.stringify([
          {
            id: "family-phone",
            token: "family-token-value",
            blocked_commands: [" Remote_Start_Drive "],
          },
        ]),
      }),
    );
    const client = config.mcpAuthTokens[0];
    if (!client) {
      throw new Error("missing client");
    }
    expect(client.blockedCommands).toEqual(["remote_start_drive"]);
    const safety = runWithClient(client, () => effectiveSafety(config));
    expect(safety.blockedCommands).toEqual(["actuate_trunk", "remote_start_drive"]);
    expect(() => assertSafeToExecute(safety, "actuate_trunk", "sensitive", true)).toThrow(/blocked/);
    expect(() => assertSafeToExecute(safety, "remote_start_drive", "sensitive", true)).toThrow(/blocked/);
    expect(() => assertSafeToExecute(safety, "door_unlock", "sensitive", true)).not.toThrow();
  });

  it("does not let a per-client profile remove a global blocked command", () => {
    const config = loadConfig(
      testEnv({
        TESLA_ALLOW_SENSITIVE_COMMANDS: "1",
        TESLA_BLOCKED_COMMANDS: "actuate_trunk",
      }),
    );
    const client = {
      id: "owner-laptop",
      token: "owner-token-value1",
      defaultVehicle: undefined,
      readOnly: undefined,
      allowSensitiveCommands: true,
      allowedVehicles: undefined,
      allowEnergy: undefined,
      blockedCommands: [],
    };
    const safety = runWithClient(client, () => effectiveSafety(config));
    expect(safety.blockedCommands).toEqual(["actuate_trunk"]);
    try {
      assertSafeToExecute(safety, "actuate_trunk", "sensitive", true);
    } catch (error) {
      expect(error).toMatchObject({ code: "command_blocked" });
    }
  });

  it("fails closed on invalid TESLA_BLOCKED_COMMANDS and per-client blocked_commands", () => {
    expect(() => loadConfig(testEnv({ TESLA_BLOCKED_COMMANDS: "actuate_trunk,," }))).toThrow(/TESLA_BLOCKED_COMMANDS/);
    expect(() =>
      loadMcpClients(
        testEnv({
          MCP_AUTH_TOKENS: JSON.stringify([
            { id: "family-phone", token: "family-token-value", blocked_commands: "actuate_trunk" },
          ]),
        }),
      ),
    ).toThrow(/blocked_commands/);
    expect(() =>
      loadMcpClients(
        testEnv({
          MCP_AUTH_TOKENS: JSON.stringify([
            { id: "family-phone", token: "family-token-value", blocked_commands: [""] },
          ]),
        }),
      ),
    ).toThrow(/blocked_commands/);
  });
});
