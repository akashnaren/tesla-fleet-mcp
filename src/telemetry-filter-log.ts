import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_BYTES = 256_000;
const REASON_PATTERN = /^[a-z0-9_]+$/;

export async function appendTelemetryFilterReasons(path: string | undefined, reasons: readonly string[]): Promise<void> {
  if (!path || reasons.length === 0) {
    return;
  }
  const lines = reasons
    .filter((reason) => REASON_PATTERN.test(reason))
    .map((reason) => JSON.stringify({ timestamp: new Date().toISOString(), tool: "fleet_telemetry_config_get", reason }));
  if (lines.length === 0) {
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  await trimTelemetryFilterLog(path);
}

async function trimTelemetryFilterLog(path: string): Promise<void> {
  const raw = await readFile(path, "utf8");
  if (Buffer.byteLength(raw) <= MAX_BYTES) {
    return;
  }
  const kept = raw.trimEnd().split("\n").slice(-500);
  await writeFile(path, `${kept.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
}
