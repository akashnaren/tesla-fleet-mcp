import mqtt, { type MqttClient } from "mqtt";
import { logError, logInfo } from "./logger.js";
import type { Runtime } from "./runtime.js";
import { ingestMqttTelemetry } from "./telemetry-receiver.js";

const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

export interface MqttMetric {
  vin: string;
  field: string;
  value: unknown;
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

export async function startTelemetryMqtt(runtime: Runtime): Promise<MqttClient | undefined> {
  const url = runtime.config.telemetryMqttUrl;
  if (!url) {
    return undefined;
  }
  const client = mqtt.connect(url, {
    username: runtime.config.telemetryMqttUsername,
    password: runtime.config.telemetryMqttPassword,
    clientId: "tesla-fleet-mcp-receiver",
    protocolVersion: 4,
    reconnectPeriod: 5_000,
  });
  const topic = `${runtime.config.telemetryMqttTopicBase}/+/v/+`;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      client.off("connect", onConnect);
      reject(error);
    };
    const onConnect = () => {
      client.off("error", onError);
      client.subscribe(topic, { qos: 1 }, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    };
    client.once("error", onError);
    client.once("connect", onConnect);
  });
  client.on("message", (messageTopic, payload) => {
    const metric = parseMqttMetric(messageTopic, payload, runtime.config.telemetryMqttTopicBase);
    if (!metric) {
      return;
    }
    void ingestMqttTelemetry(runtime, metric.vin, metric.field, metric.value).catch((error: unknown) => {
      logError(`Telemetry MQTT ingest skipped: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  client.on("error", (error) => {
    logError(`Telemetry MQTT error: ${error.message}`);
  });
  logInfo("Tesla telemetry MQTT subscriber connected");
  return client;
}

export async function closeTelemetryMqtt(client: MqttClient): Promise<void> {
  await new Promise<void>((resolve) => {
    client.end(false, {}, () => resolve());
  });
}
