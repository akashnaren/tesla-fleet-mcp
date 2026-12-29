import type { IncomingMessage, ServerResponse } from "node:http";
import { tokensEqual } from "./auth/mcp-clients.js";
import { teslaTimestampMs } from "./freshness.js";
import { snapshotFromCachedResponse } from "./snapshot-store.js";
import type { Runtime } from "./runtime.js";
import { AppError } from "./types.js";

const MAX_TELEMETRY_BYTES = 256_000;

export function telemetryReceiverEnabled(runtime: Runtime): boolean {
  return runtime.config.telemetryReceiverEnabled;
}

export async function handleTelemetryPush(
  runtime: Runtime,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!runtime.config.telemetryReceiverEnabled) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
    return;
  }
  const expected = runtime.config.telemetryReceiverToken;
  if (!expected) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "telemetry_unconfigured" }));
    return;
  }
  const presented = bearer(req);
  if (!presented || !tokensEqual(presented, expected)) {
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }
  const body = await readBody(req);
  const payload = JSON.parse(body) as Record<string, unknown>;
  const vin = typeof payload.vin === "string" ? payload.vin.trim().toUpperCase() : "";
  if (!vin) {
    throw new AppError("telemetry_invalid", "Telemetry payload requires a vin.");
  }
  if (runtime.config.allowedVins?.length && !runtime.config.allowedVins.includes(vin)) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "vehicle_not_allowed" }));
    return;
  }
  const vehicle = runtime.client.peekVehicle(vin) ?? {
    id: vin,
    vehicle_id: vin,
    vin,
    display_name: runtime.config.vehicleNicknames?.[vin] ?? vin,
    state: typeof payload.state === "string" ? payload.state : "online",
    access_type: null,
    api_version: null,
  };
  const snapshot = snapshotFromCachedResponse(vehicle, { response: payload.data ?? payload }, new Date());
  if (snapshot.odometer_miles !== null) {
    runtime.callLog.rememberOdometer(
      snapshot.vin,
      snapshot.odometer_miles,
      "cached",
      teslaTimestampMs(snapshot.block_timestamps?.vehicle_state),
    );
  }
  runtime.snapshots.set(snapshot);
  if (typeof payload.state === "string") {
    runtime.client.updateVehicleState(vin, payload.state);
  }
  res.writeHead(202, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, vin }));
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return undefined;
  }
  return header.slice("Bearer ".length);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_TELEMETRY_BYTES) {
      throw new AppError("payload_too_large", "Telemetry payload is too large.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
