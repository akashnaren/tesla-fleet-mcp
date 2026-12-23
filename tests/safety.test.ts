import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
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
});
