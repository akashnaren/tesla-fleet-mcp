import { describe, expect, it } from "vitest";
import { matchMcpClient, tokensEqual } from "../src/auth/mcp-clients.js";
import { effectiveSafety, runWithClient, vehicleAllowed } from "../src/client-context.js";
import { planSecureSteps, preflightWorkflowSteps } from "../src/mcp/workflows.js";
import { createTestRuntime, defaultFleetHandler } from "./helpers.js";
import { assertSafeToExecute, safetyLevelFor } from "../src/safety.js";
import type { AppConfig, McpClientProfile, SafetyLevel } from "../src/types.js";

type Flag = boolean | undefined;

interface SafetyCase {
  blocked: boolean;
  level: SafetyLevel;
  globalReadOnly: boolean;
  clientReadOnly: Flag;
  globalSensitive: boolean;
  clientSensitive: Flag;
  confirm: Flag;
}

function modelEffective(input: SafetyCase): Pick<AppConfig, "readOnly" | "allowSensitiveCommands" | "blockedCommands"> {
  return {
    readOnly: input.globalReadOnly || input.clientReadOnly === true,
    allowSensitiveCommands: input.globalSensitive && input.clientSensitive !== false,
    blockedCommands: input.blocked ? ["door_lock"] : [],
  };
}

function modelAllows(input: SafetyCase): boolean {
  const effective = modelEffective(input);
  if (input.blocked) {
    return false;
  }
  if (input.level === "read") {
    return true;
  }
  if (effective.readOnly) {
    return false;
  }
  if (input.level === "sensitive" && !effective.allowSensitiveCommands) {
    return false;
  }
  void input.confirm;
  return true;
}

function executes(input: SafetyCase): boolean {
  const client: McpClientProfile = {
    id: "owner-laptop",
    token: "owner-token-value1",
    defaultVehicle: undefined,
    readOnly: input.clientReadOnly,
    allowSensitiveCommands: input.clientSensitive,
    allowedVehicles: undefined,
    allowEnergy: undefined,
    blockedCommands: input.blocked ? ["door_lock"] : undefined,
  };
  const config = {
    readOnly: input.globalReadOnly,
    allowSensitiveCommands: input.globalSensitive,
    blockedCommands: [] as string[],
  };
  try {
    runWithClient(client, () => {
      assertSafeToExecute(effectiveSafety(config as AppConfig), "door_lock", input.level, input.confirm);
    });
    return true;
  } catch {
    return false;
  }
}

describe("formal model differential checks", () => {
  it("matches assertSafeToExecute and effectiveSafety for every safety flag combination", () => {
    const flags: Flag[] = [undefined, false, true];
    const levels: SafetyLevel[] = ["read", "command", "sensitive"];
    const confirms: Flag[] = [undefined, false, true];
    let cases = 0;
    for (const blocked of [false, true]) {
      for (const level of levels) {
        for (const globalReadOnly of [false, true]) {
          for (const clientReadOnly of flags) {
            for (const globalSensitive of [false, true]) {
              for (const clientSensitive of flags) {
                for (const confirm of confirms) {
                  const input: SafetyCase = {
                    blocked,
                    level,
                    globalReadOnly,
                    clientReadOnly,
                    globalSensitive,
                    clientSensitive,
                    confirm,
                  };
                  const client: McpClientProfile = {
                    id: "owner-laptop",
                    token: "owner-token-value1",
                    defaultVehicle: undefined,
                    readOnly: clientReadOnly,
                    allowSensitiveCommands: clientSensitive,
                    allowedVehicles: undefined,
                    allowEnergy: undefined,
                    blockedCommands: blocked ? ["door_lock"] : undefined,
                  };
                  const actual = runWithClient(client, () =>
                    effectiveSafety({
                      readOnly: globalReadOnly,
                      allowSensitiveCommands: globalSensitive,
                      blockedCommands: [],
                    } as AppConfig),
                  );
                  expect(actual).toEqual(modelEffective(input));
                  expect(executes(input)).toBe(modelAllows(input));
                  cases += 1;
                }
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(2 * 3 * 2 * 3 * 2 * 3 * 3);
  });

  it("denies missing or invalid bearer tokens and foreign client tokens", () => {
    const clients: McpClientProfile[] = [
      {
        id: "family-phone",
        token: "family-token-value",
        defaultVehicle: undefined,
        readOnly: true,
        allowSensitiveCommands: undefined,
        allowedVehicles: ["7SAYGDEE5PA042427"],
        allowEnergy: undefined,
        blockedCommands: undefined,
      },
      {
        id: "owner-laptop",
        token: "owner-token-value1",
        defaultVehicle: undefined,
        readOnly: undefined,
        allowSensitiveCommands: undefined,
        allowedVehicles: undefined,
        allowEnergy: undefined,
        blockedCommands: undefined,
      },
    ];
    expect(matchMcpClient("", clients)).toBeUndefined();
    expect(matchMcpClient("wrong-token-value", clients)).toBeUndefined();
    expect(matchMcpClient("family-token-value", clients)?.id).toBe("family-phone");
    expect(tokensEqual("family-token-value", "owner-token-value1")).toBe(false);
    expect(
      runWithClient(clients[0]!, () => vehicleAllowed("7SAYGDEE1RF152509", "2024 Model Y")),
    ).toBe(false);
    expect(
      runWithClient(clients[0]!, () => vehicleAllowed("7SAYGDEE5PA042427", "2023 Model Y")),
    ).toBe(true);
  });

  it("aborts a compound workflow when any planned command fails assertSafeToExecute", () => {
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_ALLOW_SENSITIVE_COMMANDS: "0",
    });
    const vehicle = {
      id: "101",
      vehicle_id: "201",
      vin: "7SAYGDEE5PA042427",
      display_name: "2023 Model Y",
      state: "online",
      access_type: "OWNER",
      api_version: 71,
    };
    const steps = planSecureSteps(vehicle, { close_windows: true, enable_sentry: false });
    expect(steps.map((step) => step.name)).toEqual(["door_lock", "window_control"]);
    const verdict = preflightWorkflowSteps(runtime, "secure_vehicle", steps, true);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.command).toBe("window_control");
    }
    for (const step of steps) {
      if (step.name === "window_control") {
        expect(() =>
          assertSafeToExecute(
            effectiveSafety(runtime.config),
            step.name,
            safetyLevelFor(step.name, "write", step.args),
            true,
          ),
        ).toThrow(/sensitive|High-impact/i);
      }
    }
  });
});
