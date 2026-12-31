import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { CHARGING_HISTORY_MAX_PAGE_SIZE } from "../charging-history-page.js";
import { assertEnergyAccess, effectiveSafety, getClientContext, vehicleAllowed } from "../client-context.js";
import {
  ensureFreshSnapshot,
  fetchCachedVehicleData,
  fetchOnDemandVehicleData,
  fetchVehicleLocation,
} from "../live-reads.js";
import type { Runtime } from "../runtime.js";
import { assertSafeToExecute, safetyLevelFor } from "../safety.js";
import { telemetryStopStatus } from "../telemetry-budget.js";
import { telemetryMqttStatus } from "../telemetry-mqtt.js";
import { AppError } from "../types.js";
import { appendTelemetryFilterReasons } from "../telemetry-filter-log.js";
import { applyTelemetryConfigIssPolicy, runWithTelemetryFilterReasons } from "../vehicle-allowlist.js";
import { assertVin } from "../vehicle-selector.js";
import { registerAccountWriteTools } from "./account-tools.js";
import { executeVehicleCommand } from "./command-exec.js";
import { COMMANDS, commandInputSchema } from "./commands.js";
import { capStructuredBytes, errorResult, jsonResult, structuredResult } from "./result.js";
import { confirmField, endpointsField, parseVehicleDataEndpoints, resourceIdField, vehicleField } from "./schemas.js";
import {
  REQUIRED_READ_TOOLS,
  REQUIRED_WORKFLOW_COMMAND_TOOLS,
  REQUIRED_WORKFLOW_READ_TOOLS,
} from "./tool-catalog.js";
import { metadataFor } from "./tool-metadata.js";
import { mergedToolsets } from "../toolsets.js";
import { registerWorkflowTools, withChargingPageFlags } from "./workflows.js";

export { REQUIRED_READ_TOOLS, REQUIRED_WORKFLOW_COMMAND_TOOLS, REQUIRED_WORKFLOW_READ_TOOLS };

function toolConfig<T extends z.ZodRawShape | undefined = undefined>(
  name: string,
  extra: { inputSchema?: T } = {},
): {
  description: string;
  annotations: ReturnType<typeof metadataFor>["annotations"];
  inputSchema?: T;
} {
  const metadata = metadataFor(name);
  return {
    description: metadata.description,
    annotations: metadata.annotations,
    ...extra,
  };
}

export function registerTools(server: McpServer, runtime: Runtime): void {
  const allowed = mergedToolsets(runtime.config.toolsets, getClientContext()?.toolsets);
  const original = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => unknown) => {
    if (allowed && !allowed.has(name)) {
      return undefined as never;
    }
    const inputSchema = config?.inputSchema;
    const nextConfig =
      inputSchema && typeof inputSchema === "object" && "vehicle" in inputSchema && !("vin" in inputSchema)
        ? {
            ...config,
            inputSchema: {
              ...(inputSchema as Record<string, unknown>),
              vin: z.string().optional().describe("Alias of vehicle."),
            },
          }
        : config;
    const wrapped = async (args: unknown, extra: unknown) => {
      if (args && typeof args === "object") {
        const record = args as Record<string, unknown>;
        if ((record.vehicle === undefined || record.vehicle === "") && typeof record.vin === "string") {
          record.vehicle = record.vin;
        }
      }
      const started = Date.now();
      try {
        const result = await handler(args, extra);
        try {
          runtime.callLog.record({
            tool: name,
            args,
            durationMs: Date.now() - started,
            result,
          });
        } catch {
          // Logging must never fail a tool call.
        }
        return result;
      } catch (error) {
        try {
          runtime.callLog.record({
            tool: name,
            args,
            durationMs: Date.now() - started,
            error,
          });
        } catch {
          // Logging must never fail a tool call.
        }
        throw error;
      }
    };
    return original(name as never, nextConfig as never, wrapped as never);
  }) as typeof server.registerTool;
  const { client, config } = runtime;

  const read = async (
    fn: () => Promise<unknown>,
    mode: "default" | "charging" | "account" | "products" | "profile" = "default",
  ) => {
    try {
      return jsonResult(await client.restrictToAllowedVehicles(await fn(), mode));
    } catch (error) {
      return errorResult(error);
    }
  };

  const readPassthrough = async (fn: () => Promise<unknown>) => {
    try {
      return jsonResult(await fn());
    } catch (error) {
      return errorResult(error);
    }
  };

  server.registerTool("list_vehicles", toolConfig("list_vehicles"), async () => {
    try {
      const vehicles = await client.restrictToAllowedVehicles(await client.listVehicles());
      return {
        ...structuredResult({ vehicles }),
        content: jsonResult(vehicles).content,
      };
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool(
    "get_vehicle",
    toolConfig("get_vehicle", {
      inputSchema: { vehicle: vehicleField },
    }),
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return client.fleetGet(`/api/1/vehicles/${encodeURIComponent(selected.vin)}`);
      }),
  );

  server.registerTool(
    "get_vehicle_data",
    toolConfig("get_vehicle_data", {
      inputSchema: {
        vehicle: vehicleField,
        endpoints: endpointsField,
        raw: z.boolean().optional(),
      },
    }),
    async ({ vehicle, endpoints, raw }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        let parsed: string | undefined;
        try {
          parsed = parseVehicleDataEndpoints(endpoints);
        } catch (error) {
          throw new AppError("invalid_endpoints", error instanceof Error ? error.message : String(error));
        }
        return fetchOnDemandVehicleData(runtime, selected, parsed, { raw: raw === true });
      }),
  );

  server.registerTool(
    "get_vehicle_data_cached",
    toolConfig("get_vehicle_data_cached", {
      inputSchema: { vehicle: vehicleField },
    }),
    async ({ vehicle }) => {
      try {
        const selected = await client.resolveVehicle(vehicle);
        return structuredResult(await client.restrictToAllowedVehicles(await fetchCachedVehicleData(runtime, selected)));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_vehicle_snapshot",
    toolConfig("get_vehicle_snapshot", {
      inputSchema: { vehicle: vehicleField },
    }),
    async ({ vehicle }) => {
      try {
        if (vehicle) {
          const selected = await client.resolveVehicle(vehicle);
          try {
            return structuredResult(await ensureFreshSnapshot(runtime, selected, { allowLive: selected.state === "online" }));
          } catch {
            return structuredResult({
              snapshot: null,
              message: "No snapshot yet. Call get_vehicle_data_cached or enable TESLA_POLLER.",
            });
          }
        }
        const allowedVehicles = await client.listVehicles();
        const snapshots = await Promise.all(
          allowedVehicles.map(async (selected) => {
            try {
              return await ensureFreshSnapshot(runtime, selected, { allowLive: false });
            } catch {
              return runtime.snapshots.serve(selected.vin, config);
            }
          }),
        );
        const payload = snapshots.filter(
          (snapshot) =>
            snapshot &&
            allowedVehicles.some((item) => item.vin === snapshot.vin) &&
            vehicleAllowed(snapshot.vin, snapshot.display_name, config.allowedVins),
        );
        await runtime.snapshots.persistWithoutLockWait();
        runtime.snapshots.refreshCommittedFile();
        return {
          ...structuredResult({
            snapshots: payload,
            snapshot: runtime.snapshots.snapshotWriteStatus() ?? "written",
          }),
          content: jsonResult(payload).content,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_vehicle_location",
    toolConfig("get_vehicle_location", {
      inputSchema: { vehicle: vehicleField },
    }),
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return fetchVehicleLocation(runtime, selected);
      }),
  );

  server.registerTool(
    "get_api_usage",
    toolConfig("get_api_usage"),
    async () => {
      try {
        return structuredResult(await runtime.usage.snapshot());
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "fleet_status",
    toolConfig("fleet_status", {
      inputSchema: {
        vehicle: vehicleField,
        vins: z.array(z.string()).optional().describe("Optional explicit VIN list"),
      },
    }),
    async ({ vehicle, vins }) =>
      read(async () => {
        const resolved = vins?.length ? vins.map((vin) => assertVin(vin)) : [(await client.resolveVehicle(vehicle)).vin];
        for (const vin of resolved) {
          await client.assertVinAllowed(vin);
        }
        return client.fleetPost("/api/1/vehicles/fleet_status", { vins: resolved });
      }),
  );

  vehicleGet(server, runtime, "mobile_enabled", "mobile_enabled");
  vehicleGet(server, runtime, "nearby_charging_sites", "nearby_charging_sites", {
    count: z.number().int().positive().optional(),
    detail: z.boolean().optional(),
    radius: z.number().positive().optional(),
  });
  vehicleGet(server, runtime, "recent_alerts", "recent_alerts");
  vehicleGet(server, runtime, "release_notes", "release_notes", {
    language: z.string().optional(),
    staged: z.boolean().optional(),
  });
  server.registerTool(
    "service_data",
    toolConfig("service_data", {
      inputSchema: { vehicle: vehicleField },
    }),
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        await client.assertVinAllowed(selected.vin);
        let data: unknown;
        try {
          data = await client.fleetGet(`/api/1/vehicles/${encodeURIComponent(selected.vin)}/service_data`);
        } catch (error) {
          throw mapServiceDataError(error);
        }
        if (isEmptyServiceData(data)) {
          throw new AppError(
            "service_data_empty",
            "Tesla service_data returned an empty body. The endpoint is GET /api/1/vehicles/{vin}/service_data.",
          );
        }
        return data;
      }),
  );
  vehicleGet(server, runtime, "share_invites", "invitations", {
    page: z.number().int().positive().optional(),
    per_page: z.number().int().min(1).max(25).optional(),
  });
  server.registerTool(
    "service_history",
    toolConfig("service_history", {
      inputSchema: {
        vehicle: vehicleField,
        page: z.number().int().positive().optional(),
        per_page: z.number().int().min(1).max(50).optional(),
      },
    }),
    async ({ vehicle, page, per_page }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        await client.assertVinAllowed(selected.vin);
        try {
          return await client.fleetGet(`/api/1/vehicles/${encodeURIComponent(selected.vin)}/service_history`, {
            page,
            per_page,
          });
        } catch (error) {
          throw mapServiceHistoryError(error);
        }
      }),
  );
  server.registerTool(
    "service_history_visit",
    toolConfig("service_history_visit", {
      inputSchema: { vehicle: vehicleField, service_visit_id: resourceIdField },
    }),
    async ({ vehicle, service_visit_id }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        await client.assertVinAllowed(selected.vin);
        try {
          return await client.fleetGet(
            `/api/1/vehicles/${encodeURIComponent(selected.vin)}/service_history/${encodeURIComponent(service_visit_id)}`,
          );
        } catch (error) {
          throw mapServiceHistoryError(error);
        }
      }),
  );
  vehicleGet(server, runtime, "drivers", "drivers");
  vehicleGet(server, runtime, "fleet_telemetry_config_get", "fleet_telemetry_config");
  vehicleGet(server, runtime, "fleet_telemetry_errors", "fleet_telemetry_errors");

  server.registerTool(
    "vehicle_specs",
    toolConfig("vehicle_specs", {
      inputSchema: { vehicle: vehicleField },
    }),
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return client.partnerGet(`/api/1/vehicles/${encodeURIComponent(selected.vin)}/specs`);
      }),
  );

  vinQuery(server, runtime, "warranty_details", "/api/1/dx/warranty/details");
  vinQuery(server, runtime, "eligible_subscriptions", "/api/1/dx/vehicles/subscriptions/eligibility");
  vinQuery(server, runtime, "eligible_upgrades", "/api/1/dx/vehicles/upgrades/eligibility");
  vinQuery(server, runtime, "options", "/api/1/dx/vehicles/options");

  server.registerTool("user_me", toolConfig("user_me"), async () =>
    read(async () => client.fleetGet("/api/1/users/me"), "profile"),
  );
  server.registerTool("user_region", toolConfig("user_region"), async () =>
    read(async () => client.fleetGet("/api/1/users/region"), "profile"),
  );
  server.registerTool("user_feature_config", toolConfig("user_feature_config"), async () =>
    read(async () => client.fleetGet("/api/1/users/feature_config"), "profile"),
  );
  server.registerTool("user_orders", toolConfig("user_orders"), async () =>
    read(async () => client.fleetGet("/api/1/users/orders"), "account"),
  );

  server.registerTool(
    "charging_history",
    toolConfig("charging_history", {
      inputSchema: {
        vin: z.string().optional(),
        startTime: z.string().optional(),
        start_time: z.string().optional(),
        endTime: z.string().optional(),
        end_time: z.string().optional(),
        pageNo: z.number().int().positive().optional(),
        page_no: z.number().int().positive().optional(),
        pageSize: z.number().int().positive().max(CHARGING_HISTORY_MAX_PAGE_SIZE).optional(),
        page_size: z.number().int().positive().max(CHARGING_HISTORY_MAX_PAGE_SIZE).optional(),
        sortBy: z.string().optional(),
        sort_by: z.string().optional(),
        sortOrder: z.enum(["ASC", "DESC"]).optional(),
        sort_order: z.enum(["ASC", "DESC"]).optional(),
      },
    }),
    async (args) => {
      try {
        const query = chargingHistoryQuery(args);
        let raw: unknown;
        if (query.vin) {
          const vin = assertVin(String(query.vin));
          await client.assertVinAllowed(vin);
          raw = await client.fleetGet("/api/1/dx/charging/history", { ...query, vin });
        } else {
          raw = await client.fleetGet("/api/1/dx/charging/history", query);
        }
        const filtered = await client.restrictToAllowedVehicles(raw, "charging");
        return jsonResult(
          withChargingPageFlags(filtered, raw, {
            pageNo: typeof query.pageNo === "number" ? query.pageNo : undefined,
            pageSize: typeof query.pageSize === "number" ? query.pageSize : undefined,
          }),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "charging_invoice",
    toolConfig("charging_invoice", {
      inputSchema: { id: z.string().describe("Invoice contentId from charging history") },
    }),
    async ({ id }) =>
      read(async () => {
        if (!id.trim() || /[\\/]/.test(id) || id.includes("..")) {
          throw new AppError("invalid_invoice_id", "Invoice id is invalid.");
        }
        await client.assertInvoiceAllowed(id);
        const result = await client.fleetGetBinary(`/api/1/dx/charging/invoice/${encodeURIComponent(id)}`);
        return {
          content_type: result.contentType ?? "application/pdf",
          pdf_base64: result.binaryBase64 ?? null,
          metadata: result.data,
        };
      }, "charging"),
  );

  server.registerTool(
    "charging_sessions",
    toolConfig("charging_sessions", {
      inputSchema: {
        vin: z.string().optional(),
        date_from: z.string().optional(),
        date_to: z.string().optional(),
        limit: z.number().int().positive().optional(),
        offset: z.number().int().min(0).optional(),
      },
    }),
    async (args) => {
      try {
        let raw: unknown;
        if (args.vin) {
          const vin = assertVin(args.vin);
          await client.assertVinAllowed(vin);
          raw = await client.fleetGet("/api/1/dx/charging/sessions", { ...args, vin });
        } else {
          raw = await client.fleetGet("/api/1/dx/charging/sessions", args);
        }
        const filtered = await client.restrictToAllowedVehicles(raw, "charging");
        return jsonResult(
          withChargingPageFlags(filtered, raw, {
            limit: typeof args.limit === "number" ? args.limit : undefined,
            offset: typeof args.offset === "number" ? args.offset : undefined,
          }),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool("energy_products", toolConfig("energy_products"), async () =>
    read(async () => {
      assertEnergyAccess();
      return client.fleetGet("/api/1/products");
    }, "products"),
  );

  energyGet(server, runtime, "energy_live_status", "live_status");
  energyGet(server, runtime, "energy_site_info", "site_info");
  energyGet(server, runtime, "energy_site_status", "site_status");
  energyGet(server, runtime, "energy_charger_live_status", "charger_live_status");
  energyGet(server, runtime, "energy_backup_time_remaining", "backup_time_remaining");
  energyGet(server, runtime, "energy_tariff_rate", "tariff_rate");

  server.registerTool(
    "energy_calendar_history",
    toolConfig("energy_calendar_history", {
      inputSchema: {
        energy_site_id: z.string(),
        kind: z.enum(["energy", "backup", "charge"]).optional(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
        period: z.string().optional(),
        time_zone: z.string().optional(),
      },
    }),
    async ({ energy_site_id, ...query }) =>
      read(async () => {
        assertEnergyAccess();
        return client.fleetGet(`/api/1/energy_sites/${encodeURIComponent(energy_site_id)}/calendar_history`, {
          kind: query.kind ?? "energy",
          start_date: query.start_date,
          end_date: query.end_date,
          period: query.period,
          time_zone: query.time_zone,
        });
      }),
  );

  energyWrite(server, runtime, "energy_backup_reserve", "backup", {
    backup_reserve_percent: z.number().int().min(0).max(100),
  });
  energyWrite(server, runtime, "energy_operation_mode", "operation", {
    default_real_mode: z.enum(["autonomous", "self_consumption", "backup"]),
  });
  energyWrite(server, runtime, "energy_storm_mode", "storm_mode", {
    enabled: z.boolean(),
  });
  energyWrite(server, runtime, "energy_time_of_use_settings", "time_of_use_settings", {
    tou_settings: z.record(z.string(), z.unknown()),
  });
  energyWrite(server, runtime, "energy_off_grid_vehicle_charging_reserve", "off_grid_vehicle_charging_reserve", {
    off_grid_vehicle_charging_reserve_percent: z.number().int().min(0).max(100),
  });
  energyWrite(server, runtime, "energy_grid_import_export", "grid_import_export", {
    disallow_charge_from_grid_with_solar_installed: z.boolean().optional(),
    customer_preferred_export_rule: z.string().optional(),
  });

  server.registerTool(
    "energy_charge_history",
    toolConfig("energy_charge_history", {
      inputSchema: {
        energy_site_id: z.string(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
        time_zone: z.string().optional(),
      },
    }),
    async ({ energy_site_id, ...query }) =>
      read(async () => {
        assertEnergyAccess();
        return client.fleetGet(`/api/1/energy_sites/${encodeURIComponent(energy_site_id)}/telemetry_history`, {
          kind: "charge",
          ...query,
        });
      }),
  );

  server.registerTool(
    "partner_public_key",
    toolConfig("partner_public_key", {
      inputSchema: {
        domain: z.string().optional().describe("Partner domain. Defaults to TESLA_PARTNER_DOMAIN."),
      },
    }),
    async ({ domain }) =>
      readPassthrough(async () => {
        const resolved = domain ?? config.partnerDomain;
        if (!resolved) {
          throw new Error("domain is required. Pass domain or set TESLA_PARTNER_DOMAIN.");
        }
        return client.partnerGet("/api/1/partner_accounts/public_key", { domain: resolved });
      }),
  );

  server.registerTool(
    "partner_telemetry_errors",
    toolConfig("partner_telemetry_errors"),
    async () => read(async () => client.partnerGet("/api/1/partner_accounts/fleet_telemetry_errors"), "account"),
  );

  server.registerTool("fleet_telemetry_error_vins", toolConfig("fleet_telemetry_error_vins"), async () =>
    read(async () => client.partnerGet("/api/1/partner_accounts/fleet_telemetry_error_vins")),
  );

  server.registerTool(
    "partner_register",
    toolConfig("partner_register", {
      inputSchema: {
        domain: z.string().optional().describe("Partner domain. Defaults to TESLA_PARTNER_DOMAIN."),
        confirm: confirmField,
      },
    }),
    async ({ domain, confirm }) => {
      try {
        assertSafeToExecute(effectiveSafety(config), "partner_register", "sensitive", confirm);
        const resolved = domain ?? config.partnerDomain;
        if (!resolved) {
          throw new AppError("partner_domain_required", "domain is required. Pass domain or set TESLA_PARTNER_DOMAIN.");
        }
        const data = await client.partnerPost("/api/1/partner_accounts", { domain: resolved });
        await runtime.audit.record({ tool: "partner_register", outcome: "ok" });
        return jsonResult(data);
      } catch (error) {
        const appError = error instanceof AppError ? error : undefined;
        await runtime.audit.record({
          tool: "partner_register",
          outcome: appError?.code === "command_blocked" || appError?.code === "confirm_required" ? "blocked" : "error",
          error_code: appError?.code ?? "command_failed",
        });
        return errorResult(error);
      }
    },
  );

  registerAccountWriteTools(server, runtime);

  server.registerTool(
    "tesla_status",
    toolConfig("tesla_status", {
      inputSchema: {
        fresh: z.boolean().optional().describe("Refresh list and stale snapshots; no wake."),
      },
    }),
    async ({ fresh }) => {
      try {
        const vehicles = await client.listVehicles({ fresh: fresh === true });
        if (fresh === true) {
          await Promise.all(vehicles.map((vehicle) => ensureFreshSnapshot(runtime, vehicle, { allowLive: false })));
        }
        return structuredResult(
          capStructuredBytes(
            {
              ...(await client.status()),
              usage: await runtime.usage.snapshot(),
              poller: {
                enabled: config.pollerEnabled,
                snapshots: await allowedSnapshotCount(runtime),
              },
              fresh_max_age_ms: config.freshMaxAgeMs,
              latency: runtime.latency.snapshot().last,
              telemetry_mqtt: telemetryMqttStatus(runtime),
              telemetry_stop: telemetryStopStatus(runtime),
            },
            3_500,
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerWorkflowTools(server, runtime);

  for (const command of COMMANDS) {
    server.registerTool(
      command.name,
      toolConfig(command.name, {
        inputSchema: commandInputSchema(command),
      }),
      async (args) => {
        try {
          const confirm = typeof args.confirm === "boolean" ? args.confirm : undefined;
          assertSafeToExecute(
            effectiveSafety(config),
            command.name,
            safetyLevelFor(command.name, "write", args as Record<string, unknown>),
            confirm,
          );
          const fresh = command.name === "wake_up";
          const resolveStartedAt = Date.now();
          const selected = await client.resolveVehicle(typeof args.vehicle === "string" ? args.vehicle : undefined, {
            fresh,
          });
          await client.assertVinAllowed(selected.vin);
          const result = await executeVehicleCommand(runtime, selected, command.name, args as Record<string, unknown>, {
            stateIsFresh: fresh,
            resolveStartedAt,
          });
          const skipped = Boolean(result && typeof result === "object" && "skipped" in result && (result as { skipped?: boolean }).skipped);
          await runtime.audit.record({
            tool: command.name,
            vin: selected.vin,
            outcome: skipped ? "skipped" : "ok",
          });
          return jsonResult(await client.restrictToAllowedVehicles(result));
        } catch (error) {
          const appError = error instanceof AppError ? error : undefined;
          await runtime.audit.record({
            tool: command.name,
            outcome: appError?.code === "command_blocked" || appError?.code === "confirm_required" ? "blocked" : "error",
            error_code: appError?.code ?? "command_failed",
          });
          return errorResult(error);
        }
      },
    );
  }
}

async function allowedSnapshotCount(runtime: Runtime): Promise<number> {
  const allowed = await runtime.client.listVehicles();
  return runtime.snapshots
    .list()
    .filter(
      (snapshot) =>
        allowed.some((vehicle) => vehicle.vin === snapshot.vin) &&
        vehicleAllowed(snapshot.vin, snapshot.display_name, runtime.config.allowedVins),
    ).length;
}

function chargingHistoryQuery(args: Record<string, unknown>): Record<string, string | number | boolean | undefined> {
  return {
    vin: typeof args.vin === "string" ? args.vin : undefined,
    startTime: stringArg(args.startTime ?? args.start_time),
    endTime: stringArg(args.endTime ?? args.end_time),
    pageNo: numberArg(args.pageNo ?? args.page_no),
    pageSize: numberArg(args.pageSize ?? args.page_size),
    sortBy: stringArg(args.sortBy ?? args.sort_by),
    sortOrder: stringArg(args.sortOrder ?? args.sort_order),
  };
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberArg(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function isEmptyServiceData(data: unknown): boolean {
  if (data === null || data === undefined || data === "") {
    return true;
  }
  if (typeof data !== "object") {
    return false;
  }
  if (Array.isArray(data)) {
    return data.length === 0;
  }
  const record = data as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) {
    return true;
  }
  if (keys.length === 1 && keys[0] === "response") {
    return isEmptyServiceData(record.response);
  }
  return false;
}

function mapServiceDataError(error: unknown): unknown {
  if (!(error instanceof AppError)) {
    return error;
  }
  if (error.details?.status === 404) {
    return new AppError(
      "service_data_not_found",
      "Tesla returned 404 for service_data. The endpoint is GET /api/1/vehicles/{vin}/service_data.",
      error.details,
    );
  }
  return error;
}

function mapServiceHistoryError(error: unknown): unknown {
  if (!(error instanceof AppError)) {
    return error;
  }
  if (error.details?.status === 404) {
    return new AppError(
      "service_visit_not_found",
      "Tesla returned 404 for this service visit. Use a service_visit_id from service_history for this VIN.",
      error.details,
    );
  }
  if (error.details?.status === 403) {
    return new AppError(
      "service_history_forbidden",
      "Tesla returned 403 for service history. This happens when Tesla has no ownership start date for the vehicle.",
      error.details,
    );
  }
  return error;
}

function vehicleGet(
  server: McpServer,
  runtime: Runtime,
  name: string,
  suffix: string,
  query: z.ZodRawShape = {},
): void {
  server.registerTool(
    name,
    toolConfig(name, { inputSchema: { vehicle: vehicleField, ...query } }),
    async (args: Record<string, unknown>) => {
      try {
        const { vehicle, ...params } = args;
        const selected = await runtime.client.resolveVehicle(typeof vehicle === "string" ? vehicle : undefined);
        await runtime.client.assertVinAllowed(selected.vin);
        const raw = await runtime.client.fleetGet(
          `/api/1/vehicles/${encodeURIComponent(selected.vin)}/${suffix}`,
          params as Record<string, string | number | boolean | undefined>,
        );
        if (name !== "fleet_telemetry_config_get") {
          return jsonResult(await runtime.client.restrictToAllowedVehicles(raw, "default"));
        }
        const reasons: string[] = [];
        const filtered = await runWithTelemetryFilterReasons(reasons, async () => {
          const prepared = applyTelemetryConfigIssPolicy(raw, selected.vin, runtime.config.allowedVins);
          return runtime.client.restrictToAllowedVehicles(prepared, "telemetry_config");
        });
        try {
          await appendTelemetryFilterReasons(runtime.config.telemetryFilterLogFile, reasons);
        } catch {
          // The filtered read still returns if the reason log cannot be written.
        }
        return jsonResult(filtered);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

function vinQuery(
  server: McpServer,
  runtime: Runtime,
  name: string,
  path: string,
): void {
  server.registerTool(
    name,
    toolConfig(name, { inputSchema: { vehicle: vehicleField } }),
    async ({ vehicle }) => {
      try {
        const selected = await runtime.client.resolveVehicle(vehicle);
        await runtime.client.assertVinAllowed(selected.vin);
        return jsonResult(
          await runtime.client.restrictToAllowedVehicles(await runtime.client.fleetGet(path, { vin: selected.vin })),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

function energyGet(
  server: McpServer,
  runtime: Runtime,
  name: string,
  suffix: string,
): void {
  server.registerTool(
    name,
    toolConfig(name, { inputSchema: { energy_site_id: z.string() } }),
    async ({ energy_site_id }) => {
      try {
        assertEnergyAccess();
        return jsonResult(
          await runtime.client.restrictToAllowedVehicles(
            await runtime.client.fleetGet(`/api/1/energy_sites/${encodeURIComponent(energy_site_id)}/${suffix}`),
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

function energyWrite(
  server: McpServer,
  runtime: Runtime,
  name: string,
  action: string,
  extra: z.ZodRawShape,
): void {
  server.registerTool(
    name,
    toolConfig(name, {
      inputSchema: {
        energy_site_id: z.string(),
        confirm: confirmField,
        ...extra,
      },
    }),
    async (args) => {
      try {
        const confirm = typeof args.confirm === "boolean" ? args.confirm : undefined;
        assertEnergyAccess();
        assertSafeToExecute(effectiveSafety(runtime.config), name, "command", confirm);
        const { energy_site_id, confirm: _confirm, ...body } = args as Record<string, unknown> & {
          energy_site_id: string;
          confirm?: boolean;
        };
        const result = await runtime.client.restrictToAllowedVehicles(
          await runtime.client.energyPost(energy_site_id, action, body),
        );
        await runtime.audit.record({ tool: name, outcome: "ok" });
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
