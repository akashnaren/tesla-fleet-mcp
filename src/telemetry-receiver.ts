import type { IncomingMessage, ServerResponse } from "node:http";
import { tokensEqual } from "./auth/mcp-clients.js";
import { teslaTimestampMs } from "./freshness.js";
import { logError } from "./logger.js";
import { longevityStoreFor } from "./longevity-store.js";
import { parseLongevityPayload } from "./longevity-signals.js";
import { redactError } from "./redact.js";
import { snapshotFromCachedResponse } from "./snapshot-store.js";
import {
  countPayloadSignals,
  localUsageUsd,
  receiveScheduleFrom,
  armTelemetryStopRetry,
  persistPendingTelemetryStop,
  stopStreamingWithoutWake,
  telemetryBudgetFor,
  telemetryStopStatus,
} from "./telemetry-budget.js";
import { isTelemetryReceiveWindow } from "./telemetry-schedule.js";
import type { Runtime } from "./runtime.js";
import { AppError } from "./types.js";

const MAX_TELEMETRY_BYTES = 256_000;
const MQTT_MERGE_TIMEOUT_MS = 2_000;
const MQTT_SEGMENT_GAP_MS = 1_000;

interface PendingMqttSample {
  fields: Record<string, unknown>;
  receivedAt: Date;
  lastMessageAt: number;
  timer: NodeJS.Timeout;
}

const pendingMqtt = new WeakMap<Runtime, Map<string, PendingMqttSample>>();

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
  if (runtime.config.longevityEnabled) {
    void armTelemetryStopRetry(runtime).catch((error: unknown) => {
      logError(redactError(error));
    });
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
  if (runtime.config.longevityEnabled && !runtime.config.allowedVins?.length) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "allowed_vins_required" }));
    return;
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
  if (runtime.config.longevityEnabled) {
    void armTelemetryStopRetry(runtime).catch((error: unknown) => {
      logError(redactError(error));
    });
  }
  if (runtime.config.longevityEnabled && !runtime.config.allowedVins?.length) {
    return "blocked";
  }
  if (runtime.config.allowedVins?.length && !runtime.config.allowedVins.includes(normalized)) {
    return "blocked";
  }
  if (!longevityReceiveOpen(runtime)) {
    return "closed";
  }
  const pending = pendingMqttFor(runtime);
  const now = runtime.now();
  const current = pending.get(normalized);
  if (
    current &&
    (Object.prototype.hasOwnProperty.call(current.fields, field) || now.getTime() - current.lastMessageAt > MQTT_SEGMENT_GAP_MS)
  ) {
    await flushMqttVin(runtime, normalized);
  }
  const sample = pending.get(normalized) ?? startPendingSample(runtime, normalized, now);
  sample.fields[field] = value;
  sample.lastMessageAt = now.getTime();
  pending.set(normalized, sample);
  return "accepted";
}

export function pendingMqttFields(runtime: Runtime, vin: string): string[] {
  return Object.keys(pendingMqtt.get(runtime)?.get(vin.trim().toUpperCase())?.fields ?? {});
}

export async function flushMqttTelemetry(runtime: Runtime): Promise<void> {
  const pending = pendingMqtt.get(runtime);
  if (!pending) {
    return;
  }
  for (const vin of [...pending.keys()]) {
    await flushMqttVin(runtime, vin);
  }
}

function pendingMqttFor(runtime: Runtime): Map<string, PendingMqttSample> {
  const existing = pendingMqtt.get(runtime);
  if (existing) {
    return existing;
  }
  const created = new Map<string, PendingMqttSample>();
  pendingMqtt.set(runtime, created);
  return created;
}

function startPendingSample(runtime: Runtime, vin: string, receivedAt: Date): PendingMqttSample {
  const sample: PendingMqttSample = {
    fields: {},
    receivedAt,
    lastMessageAt: receivedAt.getTime(),
    timer: setTimeout(() => {
      void flushMqttVin(runtime, vin).catch((error: unknown) => {
        void error;
      });
    }, MQTT_MERGE_TIMEOUT_MS),
  };
  sample.timer.unref();
  return sample;
}

async function flushMqttVin(runtime: Runtime, vin: string): Promise<void> {
  const pending = pendingMqtt.get(runtime);
  const sample = pending?.get(vin);
  if (!pending || !sample) {
    return;
  }
  clearTimeout(sample.timer);
  pending.delete(vin);
  const data: Record<string, unknown> = { ...sample.fields };
  const odometer = sample.fields.Odometer;
  if (typeof odometer === "number" || typeof odometer === "string") {
    data.vehicle_state = { odometer: Number(odometer) };
  }
  await applyTelemetryPayload(runtime, { vin, data }, vin, true, false, {
    at: sample.receivedAt,
    ts_source: "receive",
  });
}

async function applyTelemetryPayload(
  runtime: Runtime,
  payload: Record<string, unknown>,
  vin: string,
  receiveOpen: boolean,
  longevityOnlyWindow: boolean,
  stamp?: { at: Date; ts_source: "receive" },
): Promise<void> {
  const now = stamp?.at ?? runtime.now();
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
      store.record(stamp ? { ...sample, ts_source: stamp.ts_source } : sample);
    }
  }
  if (runtime.config.longevityEnabled) {
    void armTelemetryStopRetry(runtime).catch((error: unknown) => {
      logError(redactError(error));
    });
  }
  if (budget.shouldStopStreaming(await localUsageUsd(runtime)) || telemetryStopStatus(runtime).pending) {
    persistPendingTelemetryStop(runtime);
    void stopStreamingWithoutWake(runtime).catch((error: unknown) => {
      logError(redactError(error));
    });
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
