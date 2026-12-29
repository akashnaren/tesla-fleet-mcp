import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { effectiveSafety, hasVehicleAllowlist } from "../client-context.js";
import type { Runtime } from "../runtime.js";
import { assertSafeToExecute, safetyLevelFor } from "../safety.js";
import { AppError } from "../types.js";
import {
  constrainLongevityConfig,
  fleetSizeFor,
  localUsageUsd,
  receiveScheduleFrom,
  telemetryBudgetFor,
  worstCaseLongevitySignals,
  type TelemetryConfigShape,
} from "../telemetry-budget.js";
import { assertVin } from "../vehicle-selector.js";
import { errorResult, jsonResult } from "./result.js";
import { confirmField, resourceIdField, vehicleField } from "./schemas.js";
import { metadataFor } from "./tool-metadata.js";

interface WriteOutcome {
  data: unknown;
  vin?: string;
}

const telemetryConfigField = z.looseObject({
  ca: z.string(),
  hostname: z.string(),
  port: z.number().int().min(1).max(65535),
  fields: z.record(z.string(), z.looseObject({ interval_seconds: z.number() })),
});

export function registerAccountWriteTools(server: McpServer, runtime: Runtime): void {
  const { client } = runtime;

  const selectVin = async (selector: unknown): Promise<string> => {
    const selected = await client.resolveVehicle(typeof selector === "string" ? selector : undefined);
    await client.assertVinAllowed(selected.vin);
    return selected.vin;
  };

  const vehiclePath = (vin: string, suffix: string): string => `/api/1/vehicles/${encodeURIComponent(vin)}/${suffix}`;

  gatedWrite(server, runtime, "drivers_remove", { vehicle: vehicleField, share_user_id: resourceIdField }, async (args) => {
    const vin = await selectVin(args.vehicle);
    const data = await client.fleetDelete(vehiclePath(vin, "drivers"), { share_user_id: String(args.share_user_id) });
    return { data, vin };
  });

  gatedWrite(server, runtime, "share_invite_create", { vehicle: vehicleField }, async (args) => {
    const vin = await selectVin(args.vehicle);
    return { data: await client.fleetPost(vehiclePath(vin, "invitations")), vin };
  });

  gatedWrite(server, runtime, "share_invite_redeem", { code: z.string().min(1).max(256) }, async (args) => {
    // The target VIN is unknown until Tesla accepts the code, so an allowlist cannot be enforced beforehand.
    if (hasVehicleAllowlist() || Boolean(runtime.config.allowedVins?.length)) {
      throw new AppError(
        "vehicle_not_allowed",
        "share_invite_redeem is refused when a vehicle allowlist is set, because an invite can grant any vehicle.",
      );
    }
    try {
      const data = await client.fleetPost("/api/1/invitations/redeem", { code: args.code });
      client.invalidateVehicleList();
      return { data };
    } catch (error) {
      throw withoutUpstreamBody(error);
    }
  });

  gatedWrite(server, runtime, "share_invite_revoke", { vehicle: vehicleField, id: resourceIdField }, async (args) => {
    const vin = await selectVin(args.vehicle);
    const data = await client.fleetPost(vehiclePath(vin, `invitations/${encodeURIComponent(String(args.id))}/revoke`));
    return { data, vin };
  });

  gatedWrite(
    server,
    runtime,
    "fleet_telemetry_config_create",
    { vins: z.array(z.string()).min(1).max(100), config: telemetryConfigField },
    async (args) => {
      const vins = [...new Set((args.vins as string[]).map((vin) => assertVin(vin)))];
      assertTelemetryAllowlist(runtime);
      for (const vin of vins) {
        await client.assertVinAllowed(vin);
      }
      const budget = telemetryBudgetFor(runtime);
      const usageUsd = await localUsageUsd(runtime);
      let config = args.config as TelemetryConfigShape;
      if (runtime.config.longevityEnabled) {
        budget.assertFleetRewrite(vins, fleetSizeFor(runtime, vins));
        const constrained = constrainLongevityConfig(
          config,
          fleetSizeFor(runtime, vins),
          runtime.config.telemetrySignalBudget,
          receiveScheduleFrom(runtime),
        );
        config = constrained.config;
        const longevityWorst = worstCaseLongevitySignals(
          fleetSizeFor(runtime, vins),
          config,
          receiveScheduleFrom(runtime),
        );
        if (longevityWorst >= runtime.config.telemetrySignalBudget) {
          throw new AppError(
            "telemetry_budget_exceeded",
            "This Fleet Telemetry config's worst-case signal count would exceed the monthly budget.",
          );
        }
      }
      const longevityWorst = runtime.config.longevityEnabled
        ? worstCaseLongevitySignals(fleetSizeFor(runtime, vins), config, receiveScheduleFrom(runtime))
        : undefined;
      const worstCase = budget.assertCreateAllowed(vins, config, usageUsd, longevityWorst);
      const data = await client.createFleetTelemetryConfig({ vins, config });
      budget.recordCreate(vins, config, worstCase, fleetSizeFor(runtime, vins));
      return { data, ...(vins.length === 1 && vins[0] ? { vin: vins[0] } : {}) };
    },
  );

  gatedWrite(server, runtime, "fleet_telemetry_config_delete", { vehicle: vehicleField }, async (args) => {
    assertTelemetryAllowlist(runtime);
    const vin = await selectVin(args.vehicle);
    const data = await client.fleetDelete(vehiclePath(vin, "fleet_telemetry_config"));
    telemetryBudgetFor(runtime).recordDelete(vin);
    return { data, vin };
  });
}

function assertTelemetryAllowlist(runtime: Runtime): void {
  if (runtime.config.longevityEnabled && !runtime.config.allowedVins?.length) {
    throw new AppError(
      "allowed_vins_required",
      "TESLA_ALLOWED_VINS must list every car before telemetry config create or delete.",
    );
  }
}

function gatedWrite(
  server: McpServer,
  runtime: Runtime,
  name: string,
  shape: z.ZodRawShape,
  run: (args: Record<string, unknown>) => Promise<WriteOutcome>,
): void {
  const metadata = metadataFor(name);
  server.registerTool(
    name,
    {
      description: metadata.description,
      annotations: metadata.annotations,
      inputSchema: { ...shape, confirm: confirmField },
    },
    async (args: Record<string, unknown>) => {
      try {
        const confirm = typeof args.confirm === "boolean" ? args.confirm : undefined;
        assertSafeToExecute(effectiveSafety(runtime.config), name, safetyLevelFor(name, "write", args), confirm);
        const { data, vin } = await run(args);
        const result = await runtime.client.restrictToAllowedVehicles(data);
        await runtime.audit.record({ tool: name, outcome: "ok", ...(vin ? { vin } : {}) });
        return jsonResult(result);
      } catch (error) {
        const appError = error instanceof AppError ? error : undefined;
        await runtime.audit.record({
          tool: name,
          outcome: appError?.code === "command_blocked" || appError?.code === "confirm_required" ? "blocked" : "error",
          error_code: appError?.code ?? "command_failed",
        });
        return errorResult(error);
      }
    },
  );
}

// An upstream error body may echo the invite code, so only the status survives.
function withoutUpstreamBody(error: unknown): unknown {
  if (!(error instanceof AppError)) {
    return new AppError("redeem_failed", "Invite redemption failed.");
  }
  const status = error.details?.status;
  return new AppError(
    error.code,
    "Invite redemption failed.",
    typeof status === "number" ? { status } : undefined,
  );
}
