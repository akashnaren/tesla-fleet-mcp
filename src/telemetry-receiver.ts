import type { IncomingMessage, ServerResponse } from "node:http";
import { tokensEqual } from "./auth/mcp-clients.js";
import { teslaTimestampMs } from "./freshness.js";
import { longevityStoreFor } from "./longevity-store.js";
import { parseLongevityPayload } from "./longevity-signals.js";
import { snapshotFromCachedResponse } from "./snapshot-store.js";
import {
  countPayloadSignals,
  localUsageUsd,
  receiveScheduleFrom,
  stopStreamingWithoutWake,
  telemetryBudgetFor,
} from "./telemetry-budget.js";
import { isTelemetryReceiveWindow } from "./telemetry-schedule.js";
import type { Runtime } from "./runtime.js";
import { AppError } from "./types.js";

const MAX_TELEMETRY_BYTES = 256_000;

export function telemetryReceiverEnabled(runtime: Runtime): boolean {
  return runtime.config.telemetryReceiverEnabled;
}

export function longevityReceiveOpen(runtime: Runtime, now = runtime.now()): boolean {
  return isTelemetryReceiveWindow(now, receiveScheduleFrom(runtime));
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
  if (runtime.config.longevityEnabled && !longevityReceiveOpen(runtime)) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "telemetry_receive_closed" }));
    return;
  }
  const payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
  await ingestTelemetryPayload(runtime, payload, res, {
    longevityOnlyWindow: !runtime.config.longevityEnabled,
    applyReceiveWindow: runtime.config.longevityEnabled,
  });
}

export async function ingestTelemetryPayload(
  runtime: Runtime,
  payload: Record<string, unknown>,
  res: ServerResponse,
  options: { longevityOnlyWindow: boolean; applyReceiveWindow?: boolean },
): Promise<void> {
  const vin = typeof payload.vin === "string" ? payload.vin.trim().toUpperCase() : "";
  if (!vin) {
    throw new AppError("telemetry_invalid", "Telemetry payload requires a vin.");
  }
  if (runtime.config.allowedVins?.length && !runtime.config.allowedVins.includes(vin)) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "vehicle_not_allowed" }));
    return;
  }
  const applyReceiveWindow = options.applyReceiveWindow ?? runtime.config.longevityEnabled;
  const receiveOpen = applyReceiveWindow ? longevityReceiveOpen(runtime) : true;
  if (applyReceiveWindow && !options.longevityOnlyWindow && !receiveOpen) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "telemetry_receive_closed" }));
    return;
  }
  await applyTelemetryPayload(runtime, payload, vin, receiveOpen, options.longevityOnlyWindow || !applyReceiveWindow);
  res.writeHead(202, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, vin }));
}

export async function ingestMqttTelemetry(
  runtime: Runtime,
  vin: string,
  field: string,
  value: unknown,
): Promise<"accepted" | "closed" | "blocked" | "ignored"> {
  const normalized = vin.trim().toUpperCase();
  if (!normalized) {
    return "ignored";
  }
  if (runtime.config.allowedVins?.length && !runtime.config.allowedVins.includes(normalized)) {
    return "blocked";
  }
  if (!longevityReceiveOpen(runtime)) {
    return "closed";
  }
  const data: Record<string, unknown> = { [field]: value };
  if (field === "Odometer" && (typeof value === "number" || typeof value === "string")) {
    data.vehicle_state = { odometer: Number(value) };
  }
  await applyTelemetryPayload(runtime, { vin: normalized, data }, normalized, true, false);
  return "accepted";
}

async function applyTelemetryPayload(
  runtime: Runtime,
  payload: Record<string, unknown>,
  vin: string,
  receiveOpen: boolean,
  longevityOnlyWindow: boolean,
): Promise<void> {
  const now = runtime.now();
  const vehicle = runtime.client.peekVehicle(vin) ?? {
    id: vin,
    vehicle_id: vin,
    vin,
    display_name: runtime.config.vehicleNicknames?.[vin] ?? vin,
    state: typeof payload.state === "string" ? payload.state : "online",
    access_type: null,
    api_version: null,
  };
  if (longevityOnlyWindow || receiveOpen) {
    const snapshot = snapshotFromCachedResponse(vehicle, { response: payload.data ?? payload }, now);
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
  }
  const budget = telemetryBudgetFor(runtime);
  budget.recordObserved(countPayloadSignals(payload));
  const store = longevityStoreFor(runtime);
  if (store && receiveOpen) {
    const sample = parseLongevityPayload(payload, vin, now);
    if (sample) {
      store.record(sample);
    }
  }
  if (budget.shouldStopStreaming(await localUsageUsd(runtime))) {
    await stopStreamingWithoutWake(runtime);
  }
}

export async function readTelemetryBody(req: IncomingMessage): Promise<string> {
  return readBody(req);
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
