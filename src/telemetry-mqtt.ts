import mqtt, { type MqttClient } from "mqtt";
import { logError, logInfo } from "./logger.js";
import { redactError } from "./redact.js";
import type { Runtime } from "./runtime.js";
import { armTelemetryStopRetry } from "./telemetry-budget.js";
import { flushMqttTelemetry, ingestMqttTelemetry } from "./telemetry-receiver.js";

const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
export const MQTT_MERGE_TIMEOUT_MS = 2_000;
export const MQTT_BACKOFF_CAP_MS = 60_000;
const MQTT_BACKOFF_BASE_MS = 500;

export type TelemetryMqttStatus =
  | "disabled"
  | "connected"
  | "broker_unavailable"
  | "auth_failed"
  | "allowlist_required";

export interface MqttMetric {
  vin: string;
  field: string;
  value: unknown;
}

export interface TelemetryMqttHandle {
  close: () => Promise<void>;
}

const statuses = new WeakMap<Runtime, TelemetryMqttStatus>();

export function telemetryMqttStatus(runtime: Runtime): TelemetryMqttStatus {
  return statuses.get(runtime) ?? (runtime.config.telemetryMqttUrl ? "broker_unavailable" : "disabled");
}

export function setTelemetryMqttStatus(runtime: Runtime, status: TelemetryMqttStatus): void {
  statuses.set(runtime, status);
}

export function parseMqttMetric(topic: string, payload: Buffer | string, topicBase = "telemetry"): MqttMetric | undefined {
  const parts = topic.split("/");
  if (parts.length !== 4 || parts[0] !== topicBase || parts[2] !== "v") {
    return undefined;
  }
  const vin = parts[1]?.trim().toUpperCase() ?? "";
  const field = parts[3] ?? "";
  if (!VIN_RE.test(vin) || !field) {
    return undefined;
  }
  const text = typeof payload === "string" ? payload : payload.toString("utf8");
  try {
    return { vin, field, value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

export function longevityAllowlistReady(runtime: Runtime): boolean {
  return Boolean(runtime.config.allowedVins?.length);
}

export async function startTelemetryMqtt(runtime: Runtime): Promise<TelemetryMqttHandle | undefined> {
  const url = runtime.config.telemetryMqttUrl;
  if (runtime.config.longevityEnabled && longevityAllowlistReady(runtime)) {
    void armTelemetryStopRetry(runtime).catch((error: unknown) => {
      logError(redactError(error));
    });
  }
  if (!url) {
    setTelemetryMqttStatus(runtime, "disabled");
    return undefined;
  }
  if (runtime.config.longevityEnabled && !longevityAllowlistReady(runtime)) {
    setTelemetryMqttStatus(runtime, "allowlist_required");
    logError("Longevity telemetry refused to start: TESLA_ALLOWED_VINS is empty.");
    return undefined;
  }

  const topic = `${runtime.config.telemetryMqttTopicBase}/+/v/+`;
  let closed = false;
  let client: MqttClient | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let attempt = 0;
  setTelemetryMqttStatus(runtime, "broker_unavailable");

  const scheduleRetry = () => {
    if (closed || retryTimer) {
      return;
    }
    const delay = backoffDelayMs(attempt);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, delay);
    retryTimer.unref();
  };

  const connect = () => {
    if (closed) {
      return;
    }
    client?.removeAllListeners();
    client?.end(true);
    const next = mqtt.connect(url, {
      username: runtime.config.telemetryMqttUsername,
      password: runtime.config.telemetryMqttPassword,
      clientId: "tesla-fleet-mcp-receiver",
      protocolVersion: 4,
      reconnectPeriod: 0,
      connectTimeout: 5_000,
    });
    client = next;
    next.on("connect", () => {
      next.subscribe(topic, { qos: 1 }, (error) => {
        if (error) {
          setTelemetryMqttStatus(runtime, "broker_unavailable");
          logError(`Telemetry MQTT subscribe failed: ${error.message}`);
          next.end(true);
          scheduleRetry();
          return;
        }
        attempt = 0;
        setTelemetryMqttStatus(runtime, "connected");
        logInfo("Tesla telemetry MQTT subscriber connected");
      });
    });
    next.on("message", (messageTopic, payload) => {
      const metric = parseMqttMetric(messageTopic, payload, runtime.config.telemetryMqttTopicBase);
      if (!metric) {
        return;
      }
      void ingestMqttTelemetry(runtime, metric.vin, metric.field, metric.value).catch((error: unknown) => {
        logError(`Telemetry MQTT ingest skipped: ${error instanceof Error ? error.message : String(error)}`);
      });
    });
    next.on("error", (error) => {
      const status = isAuthError(error) ? "auth_failed" : "broker_unavailable";
      setTelemetryMqttStatus(runtime, status);
      logError(`Telemetry MQTT error: ${error.message}`);
    });
    next.on("close", () => {
      if (closed) {
        return;
      }
      if (telemetryMqttStatus(runtime) === "connected") {
        setTelemetryMqttStatus(runtime, "broker_unavailable");
      }
      scheduleRetry();
    });
  };

  connect();
  return {
    close: async () => {
      closed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      await flushMqttTelemetry(runtime);
      const current = client;
      client = undefined;
      if (!current) {
        return;
      }
      await new Promise<void>((resolve) => {
        current.end(false, {}, () => resolve());
      });
    },
  };
}

export async function closeTelemetryMqtt(handle: TelemetryMqttHandle): Promise<void> {
  await handle.close();
}

export function backoffDelayMs(attempt: number, random = Math.random): number {
  const exp = Math.min(MQTT_BACKOFF_CAP_MS, MQTT_BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  const jittered = Math.round(exp * (0.5 + random() * 0.5));
  return Math.min(MQTT_BACKOFF_CAP_MS, Math.max(1, jittered));
}

function isAuthError(error: Error): boolean {
  const text = error.message.toLowerCase();
  return text.includes("not authorized") || text.includes("bad username") || text.includes("bad user name or password");
}
