import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Runtime } from "../runtime.js";
import { fleetSummary } from "./workflows.js";

export function registerResourcesAndPrompts(server: McpServer, runtime: Runtime): void {
  server.registerResource(
    "vehicles-summary",
    "tesla://vehicles/summary",
    {
      description: "Cached vehicle summary. Never wakes the car.",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "tesla://vehicles/summary",
          mimeType: "application/json",
          text: JSON.stringify(await fleetSummary(runtime)),
        },
      ],
    }),
  );

  server.registerPrompt(
    "pre_drive_check",
    { description: "Zero-wake trip readiness, then optional prepare_drive." },
    async () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Run check_trip_readiness from cache. If the user wants the car prepped, call prepare_drive with confirm only after they approve. Never wake unless they asked.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "overnight_security_check",
    { description: "Zero-wake overnight lock, closure, and charge audit." },
    async () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Run check_overnight_readiness for every allowed vehicle. Do not wake. Recommend secure_vehicle only after the user confirms.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "charging_summary",
    { description: "Charging history rollup plus current cached charge state." },
    async () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Call get_charging_summary. Prefer cached charge state. Do not wake the car or start a live vehicle_data read unless asked.",
          },
        },
      ],
    }),
  );
}
