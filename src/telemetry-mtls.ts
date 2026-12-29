import type { Server } from "node:https";
import type { Runtime } from "./runtime.js";
import { AppError } from "./types.js";

export async function startTelemetryMtls(runtime: Runtime): Promise<Server | undefined> {
  if (!runtime.config.telemetryMtlsEnabled) {
    return undefined;
  }
  throw new AppError(
    "telemetry_mtls_replaced",
    "Cars send protobuf over mTLS WebSocket to tesla/fleet-telemetry. This JSON mTLS listener is disabled. Subscribe to the local MQTT hop instead.",
  );
}

export async function closeTelemetryMtls(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
