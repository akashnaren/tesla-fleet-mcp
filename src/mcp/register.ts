import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { assertEnergyAccess, effectiveSafety, vehicleAllowed } from "../client-context.js";
import { fetchCachedVehicleData, fetchOnDemandVehicleData, fetchVehicleLocation } from "../live-reads.js";
import type { Runtime } from "../runtime.js";
import { assertSafeToExecute, safetyLevelFor } from "../safety.js";
import { AppError } from "../types.js";
import { assertVin } from "../vehicle-selector.js";
import { COMMANDS, commandInputSchema } from "./commands.js";
import { errorResult, jsonResult } from "./result.js";
import { confirmField, vehicleField } from "./schemas.js";
import {
  REQUIRED_WORKFLOW_COMMAND_TOOLS,
  REQUIRED_WORKFLOW_READ_TOOLS,
  registerWorkflowTools,
} from "./workflows.js";

export { REQUIRED_WORKFLOW_COMMAND_TOOLS, REQUIRED_WORKFLOW_READ_TOOLS };

export const REQUIRED_READ_TOOLS = [
  "list_vehicles",
  "get_vehicle",
  "get_vehicle_data",
  "get_vehicle_data_cached",
  "get_vehicle_snapshot",
  "get_vehicle_location",
  "get_api_usage",
  "fleet_status",
  "mobile_enabled",
  "nearby_charging_sites",
  "recent_alerts",
  "release_notes",
  "service_data",
  "share_invites",
  "vehicle_specs",
  "warranty_details",
  "drivers",
  "fleet_telemetry_config_get",
  "fleet_telemetry_errors",
  "eligible_subscriptions",
  "eligible_upgrades",
  "options",
  "user_me",
  "user_region",
  "user_feature_config",
  "user_orders",
  "charging_history",
  "charging_invoice",
  "charging_sessions",
  "energy_products",
  "energy_live_status",
  "energy_site_info",
  "energy_calendar_history",
  "energy_backup_reserve",
  "energy_operation_mode",
  "energy_storm_mode",
  "energy_time_of_use_settings",
  "energy_off_grid_vehicle_charging_reserve",
  "energy_grid_import_export",
  "energy_charge_history",
  "partner_public_key",
  "partner_telemetry_errors",
  "tesla_status",
  ...REQUIRED_WORKFLOW_READ_TOOLS,
] as const;

export function registerTools(server: McpServer, runtime: Runtime): void {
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

  server.registerTool("list_vehicles", { description: "List vehicles on the Tesla account as VehicleSummary objects." }, async () =>
    read(async () => client.listVehicles()),
  );

  server.registerTool(
    "get_vehicle",
    {
      description: "Get vehicle details for a selected vehicle.",
      inputSchema: { vehicle: vehicleField },
    },
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return client.fleetGet(`/api/1/vehicles/${encodeURIComponent(selected.vin)}`);
      }),
  );

  server.registerTool(
    "get_vehicle_data",
    {
      description:
        "Fetch live vehicle data only while the car is online. Never wakes the car. After the daily live-read cap, or when the car is asleep or offline, returns the cached snapshot instead. Optional endpoints filter is a semicolon-separated list such as charge_state;climate_state. Location and drive_state endpoints are rejected, and location fields are stripped from other live reads. Use get_vehicle_location for live location.",
      inputSchema: {
        vehicle: vehicleField,
        endpoints: z.string().optional().describe("Semicolon-separated vehicle_data endpoints"),
      },
    },
    async ({ vehicle, endpoints }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return fetchOnDemandVehicleData(runtime, selected, endpoints);
      }),
  );

  server.registerTool(
    "get_vehicle_data_cached",
    {
      description:
        "Read last-reported cached vehicle data. Works while the car is asleep or offline and never wakes it. Returns each block timestamp. 404 means no cache; 412 means the vehicle does not support cached data. This call is not charged.",
      inputSchema: { vehicle: vehicleField },
    },
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return fetchCachedVehicleData(runtime, selected);
      }),
  );

  server.registerTool(
    "get_vehicle_snapshot",
    {
      description:
        "Return the in-process cached snapshot for allowed vehicles, including fetched_at, block timestamps, data age, and a stale flag. Does not call Tesla.",
      inputSchema: { vehicle: vehicleField },
    },
    async ({ vehicle }) =>
      readPassthrough(async () => {
        if (vehicle) {
          const selected = await client.resolveVehicle(vehicle);
          const snapshot = runtime.snapshots.serve(selected.vin, config);
          if (!snapshot) {
            return { snapshot: null, message: "No snapshot yet. Call get_vehicle_data_cached or enable TESLA_POLLER." };
          }
          return snapshot;
        }
        const allowed = await client.listVehicles();
        return runtime.snapshots
          .serveAll(config)
          .filter((snapshot) => allowed.some((item) => item.vin === snapshot.vin) && vehicleAllowed(snapshot.vin, snapshot.display_name));
      }),
  );

  server.registerTool(
    "get_vehicle_location",
    {
      description:
        "Fetch live location_data. Only works while the car is online and never wakes it. A live location read shows a location-sharing icon on the car. Location is not available from vehicle_data_cached.",
      inputSchema: { vehicle: vehicleField },
    },
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return fetchVehicleLocation(runtime, selected);
      }),
  );

  server.registerTool(
    "get_api_usage",
    {
      description:
        "Report locally counted billed Fleet calls for today and this month: live vehicle_data, commands, and wakes. List and vehicle_data_cached reads are not charged and are omitted.",
    },
    async () => readPassthrough(async () => runtime.usage.snapshot()),
  );

  server.registerTool(
    "fleet_status",
    {
      description: "Get fleet status for one or more VINs, including whether Vehicle Command Protocol is required.",
      inputSchema: {
        vehicle: vehicleField,
        vins: z.array(z.string()).optional().describe("Optional explicit VIN list"),
      },
    },
    async ({ vehicle, vins }) =>
      read(async () => {
        const resolved = vins?.length ? vins.map((vin) => assertVin(vin)) : [(await client.resolveVehicle(vehicle)).vin];
        for (const vin of resolved) {
          await client.assertVinAllowed(vin);
        }
        return client.fleetPost("/api/1/vehicles/fleet_status", { vins: resolved });
      }),
  );

  vehicleGet(server, runtime, "mobile_enabled", "Check whether mobile access is enabled.", "mobile_enabled");
  vehicleGet(
    server,
    runtime,
    "nearby_charging_sites",
    "List nearby charging sites for the vehicle.",
    "nearby_charging_sites",
  );
  vehicleGet(server, runtime, "recent_alerts", "List recent vehicle alerts.", "recent_alerts");
  vehicleGet(server, runtime, "release_notes", "Get firmware release notes.", "release_notes");
  vehicleGet(server, runtime, "service_data", "Get vehicle service status.", "service_data");
  vehicleGet(server, runtime, "share_invites", "List active share invites.", "invitations");
  vehicleGet(server, runtime, "drivers", "List allowed drivers for the vehicle.", "drivers");
  vehicleGet(
    server,
    runtime,
    "fleet_telemetry_config_get",
    "Get the vehicle fleet telemetry configuration.",
    "fleet_telemetry_config",
  );
  vehicleGet(
    server,
    runtime,
    "fleet_telemetry_errors",
    "Get recent fleet telemetry errors for the vehicle.",
    "fleet_telemetry_errors",
  );

  server.registerTool(
    "vehicle_specs",
    {
      description: "Get vehicle specs. Requires a partner token; billed endpoint.",
      inputSchema: { vehicle: vehicleField },
    },
    async ({ vehicle }) =>
      read(async () => {
        const selected = await client.resolveVehicle(vehicle);
        return client.partnerGet(`/api/1/vehicles/${encodeURIComponent(selected.vin)}/specs`);
      }),
  );

  vinQuery(server, runtime, "warranty_details", "Get warranty details.", "/api/1/dx/warranty/details");
  vinQuery(
    server,
    runtime,
    "eligible_subscriptions",
    "Get eligible subscriptions.",
    "/api/1/dx/vehicles/subscriptions/eligibility",
  );
  vinQuery(server, runtime, "eligible_upgrades", "Get eligible upgrades.", "/api/1/dx/vehicles/upgrades/eligibility");
  vinQuery(server, runtime, "options", "Get vehicle option details.", "/api/1/dx/vehicles/options");

  server.registerTool("user_me", { description: "Get the authenticated Tesla user profile." }, async () =>
    read(async () => client.fleetGet("/api/1/users/me"), "profile"),
  );
  server.registerTool("user_region", { description: "Get the user's region and Fleet API base URL." }, async () =>
    read(async () => client.fleetGet("/api/1/users/region"), "profile"),
  );
  server.registerTool("user_feature_config", { description: "Get user feature flags." }, async () =>
    read(async () => client.fleetGet("/api/1/users/feature_config"), "profile"),
  );
  server.registerTool("user_orders", { description: "Get active user orders." }, async () =>
    read(async () => client.fleetGet("/api/1/users/orders"), "account"),
  );

  server.registerTool(
    "charging_history",
    {
      description: "Get paginated charging history.",
      inputSchema: {
        vin: z.string().optional(),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        pageNo: z.number().int().optional(),
        pageSize: z.number().int().optional(),
        sortBy: z.string().optional(),
        sortOrder: z.enum(["ASC", "DESC"]).optional(),
      },
    },
    async (args) =>
      read(async () => {
        if (args.vin) {
          const vin = assertVin(args.vin);
          await client.assertVinAllowed(vin);
          return client.fleetGet("/api/1/dx/charging/history", { ...args, vin });
        }
        return client.fleetGet("/api/1/dx/charging/history", args);
      }, "charging"),
  );

  server.registerTool(
    "charging_invoice",
    {
      description: "Download a charging invoice PDF as base64.",
      inputSchema: { id: z.string().describe("Invoice contentId from charging history") },
    },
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
      }),
  );

  server.registerTool(
    "charging_sessions",
    {
      description: "Get charging sessions. Business fleet accounts only.",
      inputSchema: {
        vin: z.string().optional(),
        date_from: z.string().optional(),
        date_to: z.string().optional(),
        limit: z.number().int().optional(),
        offset: z.number().int().optional(),
      },
    },
    async (args) =>
      read(async () => {
        if (args.vin) {
          const vin = assertVin(args.vin);
          await client.assertVinAllowed(vin);
          return client.fleetGet("/api/1/dx/charging/sessions", { ...args, vin });
        }
        return client.fleetGet("/api/1/dx/charging/sessions", args);
      }, "charging"),
  );

  server.registerTool("energy_products", { description: "List Tesla energy products on the account." }, async () =>
    read(async () => {
      assertEnergyAccess();
      return client.fleetGet("/api/1/products");
    }, "products"),
  );

  energyGet(server, runtime, "energy_live_status", "Get live energy site status.", "live_status");
  energyGet(server, runtime, "energy_site_info", "Get energy site info.", "site_info");

  server.registerTool(
    "energy_calendar_history",
    {
      description: "Get energy site calendar history.",
      inputSchema: {
        energy_site_id: z.string(),
        kind: z.enum(["energy", "backup", "charge"]).optional(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
        period: z.string().optional(),
        time_zone: z.string().optional(),
      },
    },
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

  energyWrite(server, runtime, "energy_backup_reserve", "Set backup reserve percent.", "backup", {
    backup_reserve_percent: z.number().int().min(0).max(100),
  });
  energyWrite(server, runtime, "energy_operation_mode", "Set energy operation mode.", "operation", {
    default_real_mode: z.enum(["autonomous", "self_consumption", "backup"]),
  });
  energyWrite(server, runtime, "energy_storm_mode", "Enable or disable Storm Watch.", "storm_mode", {
    enabled: z.boolean(),
  });
  energyWrite(
    server,
    runtime,
    "energy_time_of_use_settings",
    "Update time-of-use tariff settings.",
    "time_of_use_settings",
    { tou_settings: z.record(z.string(), z.unknown()) },
  );
  energyWrite(
    server,
    runtime,
    "energy_off_grid_vehicle_charging_reserve",
    "Set off-grid vehicle charging reserve percent.",
    "off_grid_vehicle_charging_reserve",
    { off_grid_vehicle_charging_reserve_percent: z.number().int().min(0).max(100) },
  );
  energyWrite(
    server,
    runtime,
    "energy_grid_import_export",
    "Configure grid charging and export rules.",
    "grid_import_export",
    {
      disallow_charge_from_grid_with_solar_installed: z.boolean().optional(),
      customer_preferred_export_rule: z.string().optional(),
    },
  );

  server.registerTool(
    "energy_charge_history",
    {
      description: "Get Wall Connector charge history for an energy site.",
      inputSchema: {
        energy_site_id: z.string(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
        time_zone: z.string().optional(),
      },
    },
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
    {
      description: "Get the registered partner public key for a domain. Requires a partner token.",
      inputSchema: {
        domain: z.string().optional().describe("Partner domain. Defaults to TESLA_PARTNER_DOMAIN."),
      },
    },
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
    { description: "Get partner-level fleet telemetry errors. Requires a partner token." },
    async () => read(async () => client.partnerGet("/api/1/partner_accounts/fleet_telemetry_errors"), "account"),
  );

  server.registerTool(
    "tesla_status",
    {
      description:
        "Report config health, region, proxy reachability, and token expiry. Never returns secrets or tokens.",
    },
    async () =>
      readPassthrough(async () => ({
        ...(await client.status()),
        usage: await runtime.usage.snapshot(),
        poller: {
          enabled: config.pollerEnabled,
          snapshots: await allowedSnapshotCount(runtime),
        },
      })),
  );

  registerWorkflowTools(server, runtime);

  for (const command of COMMANDS) {
    server.registerTool(
      command.name,
      {
        description: command.description,
        inputSchema: commandInputSchema(command),
      },
      async (args) => {
        try {
          const confirm = typeof args.confirm === "boolean" ? args.confirm : undefined;
          assertSafeToExecute(
            effectiveSafety(config),
            command.name,
            safetyLevelFor(command.name, "write", args as Record<string, unknown>),
            confirm,
          );
          const selected = await client.resolveVehicle(
            typeof args.vehicle === "string" ? args.vehicle : undefined,
          );
          const body = command.toBody(args as Record<string, unknown>);
          await client.assertVinAllowed(selected.vin);
          const result =
            command.name === "wake_up"
              ? await client.wakeUp(selected.vin)
              : await client.sendCommand(selected.vin, command.apiCommand, body);
          return jsonResult(await client.restrictToAllowedVehicles({ vehicle: selected, result }));
        } catch (error) {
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
        vehicleAllowed(snapshot.vin, snapshot.display_name),
    ).length;
}

function vehicleGet(
  server: McpServer,
  runtime: Runtime,
  name: string,
  description: string,
  suffix: string,
): void {
  server.registerTool(
    name,
    { description, inputSchema: { vehicle: vehicleField } },
    async ({ vehicle }) => {
      try {
        const selected = await runtime.client.resolveVehicle(vehicle);
        await runtime.client.assertVinAllowed(selected.vin);
        return jsonResult(
          await runtime.client.restrictToAllowedVehicles(
            await runtime.client.fleetGet(`/api/1/vehicles/${encodeURIComponent(selected.vin)}/${suffix}`),
          ),
        );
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
  description: string,
  path: string,
): void {
  server.registerTool(
    name,
    { description, inputSchema: { vehicle: vehicleField } },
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
  description: string,
  suffix: string,
): void {
  server.registerTool(
    name,
    { description, inputSchema: { energy_site_id: z.string() } },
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
  description: string,
  action: string,
  extra: z.ZodRawShape,
): void {
  server.registerTool(
    name,
    {
      description: `${description} Requires confirm: true unless read-only mode is off and confirmation is provided.`,
      inputSchema: {
        energy_site_id: z.string(),
        confirm: confirmField,
        ...extra,
      },
    },
    async (args) => {
      try {
        const confirm = typeof args.confirm === "boolean" ? args.confirm : undefined;
        assertEnergyAccess();
        assertSafeToExecute(effectiveSafety(runtime.config), name, "command", confirm);
        const { energy_site_id, confirm: _confirm, ...body } = args as Record<string, unknown> & {
          energy_site_id: string;
          confirm?: boolean;
        };
        return jsonResult(
          await runtime.client.restrictToAllowedVehicles(await runtime.client.energyPost(energy_site_id, action, body)),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
