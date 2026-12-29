import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { CallFrictionLog } from "../src/call-friction-log.js";

const VIN = "5YJ3E1EA1KF000001";
const LIVE_AT_MS = Date.parse("2026-12-29T08:00:00.000Z");
const RESET_AT = new Date("2026-12-29T08:10:00.000Z");
const CACHED_AFTER_RESET_MS = Date.parse("2026-12-29T08:10:01.000Z");
const LIVE_AFTER_RESET_MS = Date.parse("2026-12-29T08:10:02.000Z");

function plentyOfDisk() {
  return { freeBytes: 10 * 1024 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 * 1024 };
}

function markerCount(path: string): number {
  const db = new DatabaseSync(path);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM odometer_reset_markers`).get() as { n?: number };
  db.close();
  return Number(row.n ?? 0);
}

describe("odometer reset marker", () => {
  it("keeps a reset value across a newer cached pre-correction reading until a live read raises it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-marker-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const writer = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    writer.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    writer.overrideOdometer(VIN, 1200);
    writer.close();

    const server = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    now = new Date(CACHED_AFTER_RESET_MS);
    server.rememberOdometer(VIN, 11111.1, "cached", CACHED_AFTER_RESET_MS);
    expect(server.lastOdometer(VIN)?.miles).toBe(1200);
    expect(server.lastOdometer(VIN)?.source).toBe("override");
    now = new Date(LIVE_AFTER_RESET_MS);
    server.rememberOdometer(VIN, 11112.4, "live", LIVE_AFTER_RESET_MS);
    expect(server.lastOdometer(VIN)?.miles).toBe(11112.4);
    server.close();
  });

  it("clears the reset marker after the first live reading", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-marker-clear-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 11111.1, "live", LIVE_AT_MS);
    now = RESET_AT;
    log.overrideOdometer(VIN, 1200);
    expect(markerCount(path)).toBe(1);
    now = new Date(CACHED_AFTER_RESET_MS);
    log.rememberOdometer(VIN, 11111.1, "cached", CACHED_AFTER_RESET_MS);
    expect(markerCount(path)).toBe(1);
    now = new Date(LIVE_AFTER_RESET_MS);
    log.rememberOdometer(VIN, 1100, "live", LIVE_AFTER_RESET_MS);
    expect(log.lastOdometer(VIN)?.miles).toBe(1100);
    expect(markerCount(path)).toBe(0);
    log.close();
  });
});
