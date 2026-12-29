import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isPacificRestWindow } from "../src/call-friction-log.js";
import { longevityStoreFor } from "../src/longevity-store.js";
import { pollerIntervalMs } from "../src/poller-schedule.js";
import { flushMqttTelemetry, ingestMqttTelemetry } from "../src/telemetry-receiver.js";
import { isTelemetryReceiveWindow } from "../src/telemetry-schedule.js";
import { createTestRuntime, defaultFleetHandler } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
const SCHEDULE = { startHour: 7, endHour: 20, timeZone: "America/Los_Angeles" };
const DAY_INTERVAL_MS = 15 * 60 * 1000;
const NIGHT_INTERVAL_MS = 60 * 60 * 1000;
const DAYTIME = new Date("2026-07-15T18:00:00.000Z");

const WINDOW_EDGE_DAYS = ["2026-01-15", "2026-07-15", "2026-03-08", "2026-11-01"] as const;

function pacificWallTime(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}T${value("hour")}:${value("minute")}:${value("second")}`;
}

function instantAtPacific(day: string, hms: string): Date {
  for (const offset of ["-08:00", "-07:00"]) {
    const candidate = new Date(`${day}T${hms}${offset}`);
    if (pacificWallTime(candidate) === `${day}T${hms}`) {
      return candidate;
    }
  }
  throw new Error(`no America/Los_Angeles instant for ${day} ${hms}`);
}

describe("Pacific receive window edges", () => {
  it.each(WINDOW_EDGE_DAYS)("opens at 7:00 and closes at 20:00 America/Los_Angeles on %s", (day) => {
    const beforeOpen = instantAtPacific(day, "06:59:00");
    const open = instantAtPacific(day, "07:00:00");
    const beforeClose = instantAtPacific(day, "19:59:00");
    const close = instantAtPacific(day, "20:00:00");

    expect(pacificWallTime(beforeOpen)).toBe(`${day}T06:59:00`);
    expect(pacificWallTime(open)).toBe(`${day}T07:00:00`);
    expect(pacificWallTime(beforeClose)).toBe(`${day}T19:59:00`);
    expect(pacificWallTime(close)).toBe(`${day}T20:00:00`);

    expect(isTelemetryReceiveWindow(beforeOpen, SCHEDULE)).toBe(false);
    expect(isTelemetryReceiveWindow(open, SCHEDULE)).toBe(true);
    expect(isTelemetryReceiveWindow(beforeClose, SCHEDULE)).toBe(true);
    expect(isTelemetryReceiveWindow(close, SCHEDULE)).toBe(false);

    expect(isPacificRestWindow(beforeOpen)).toBe(true);
    expect(isPacificRestWindow(open)).toBe(false);
    expect(isPacificRestWindow(beforeClose)).toBe(false);
    expect(isPacificRestWindow(close)).toBe(true);

    expect(pollerIntervalMs(beforeOpen, DAY_INTERVAL_MS, NIGHT_INTERVAL_MS)).toBe(NIGHT_INTERVAL_MS);
    expect(pollerIntervalMs(open, DAY_INTERVAL_MS, NIGHT_INTERVAL_MS)).toBe(DAY_INTERVAL_MS);
    expect(pollerIntervalMs(beforeClose, DAY_INTERVAL_MS, NIGHT_INTERVAL_MS)).toBe(DAY_INTERVAL_MS);
    expect(pollerIntervalMs(close, DAY_INTERVAL_MS, NIGHT_INTERVAL_MS)).toBe(NIGHT_INTERVAL_MS);
  });

  it("keeps MQTT samples recorded on the injected runtime clock after the 90-day wall-clock horizon", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-runtime-clock-"));
    const { runtime } = createTestRuntime(defaultFleetHandler, {
      TESLA_LONGEVITY: "1",
      TESLA_LONGEVITY_FILE: join(dir, "longevity.sqlite"),
      TESLA_TOKENS_FILE: join(dir, "tokens.json"),
      TESLA_ALLOWED_VINS: VIN,
    });
    runtime.now = () => DAYTIME;
    expect(await ingestMqttTelemetry(runtime, VIN, "Soc", 70)).toBe("accepted");
    await flushMqttTelemetry(runtime);
    expect(longevityStoreFor(runtime)?.samplesFor(VIN)).toHaveLength(1);
    expect(longevityStoreFor(runtime)?.samplesFor(VIN)[0]?.recorded_at).toBe(DAYTIME.toISOString());
  });
});
