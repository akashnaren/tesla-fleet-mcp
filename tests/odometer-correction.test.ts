import { spawn } from "node:child_process";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { CallFrictionLog, HASH_KEY_BYTES, loadOrCreateHashKey } from "../src/call-friction-log.js";
import { fetchCachedVehicleData, fetchOnDemandVehicleData } from "../src/live-reads.js";
import { runOdometerCli } from "../src/odometer-cli.js";
import { createTestRuntime, defaultFleetHandler, jsonResponse } from "./helpers.js";

const VIN = "5YJ3E1EA1KF000001";
// Fixed Tesla time before the CLI reset write, so a later cached 9000 cannot
// replace the override just because Date.now() ticked forward a millisecond.
const CACHED_READING_AT_S = 1_735_689_600;

function plentyOfDisk() {
  return { freeBytes: 10 * 1024 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 * 1024 };
}

describe("odometer correction, Tesla recency, and HMAC key create", () => {
  it("replaces a stored high odometer only through the explicit CLI reset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-reset-"));
    const { runtime } = createTestRuntime(
      (call) => {
        if (call.url.includes("/vehicle_data") && !call.url.includes("cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70 },
              vehicle_state: { odometer: 11111.1, locked: true, timestamp: 1_800_000_000 },
            },
          });
        }
        if (call.url.includes("/vehicle_data_cached")) {
          return jsonResponse({
            response: {
              charge_state: { battery_level: 70, timestamp: CACHED_READING_AT_S },
              vehicle_state: { odometer: 9000, locked: true, timestamp: CACHED_READING_AT_S },
            },
          });
        }
        return defaultFleetHandler(call);
      },
      { TESLA_TOKENS_FILE: join(dir, "tokens.json"), TESLA_DEFAULT_VEHICLE: VIN },
    );
    const vehicle = (await runtime.client.listVehicles()).find((item) => item.vin === VIN);
    if (!vehicle) {
      throw new Error("missing vehicle");
    }
    await fetchOnDemandVehicleData(runtime, vehicle);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);
    await fetchCachedVehicleData(runtime, vehicle);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);

    await expect(runOdometerCli(runtime, ["reset", "--vehicle", VIN, "--miles", "1200"])).rejects.toMatchObject({
      code: "odometer_reset_required",
    });
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(11111.1);

    await runOdometerCli(runtime, ["reset", "--reset", "--vehicle", VIN, "--miles", "1200"]);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200);
    expect(runtime.callLog.lastOdometer(VIN)?.source).toBe("override");

    await fetchCachedVehicleData(runtime, vehicle);
    expect(runtime.callLog.lastOdometer(VIN)?.miles).toBe(1200);
  });

  it("keeps a newer Tesla timestamp over a later local write of older car data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-recency-"));
    let now = new Date("2026-12-29T08:00:10.000Z");
    const log = new CallFrictionLog(join(dir, "call-friction.sqlite"), () => now, plentyOfDisk, () => false);
    log.rememberOdometer(VIN, 20000, "live", Date.parse("2026-12-29T08:00:00.000Z"));
    now = new Date("2026-12-29T08:00:20.000Z");
    log.rememberOdometer(VIN, 20050, "cached", Date.parse("2026-12-29T07:59:00.000Z"));
    expect(log.lastOdometer(VIN)?.miles).toBe(20000);
    now = new Date("2026-12-29T08:00:30.000Z");
    log.rememberOdometer(VIN, 20010, "live", Date.parse("2026-12-29T08:00:25.000Z"));
    expect(log.lastOdometer(VIN)?.miles).toBe(20010);
  });

  it("falls back to local write time when Tesla timestamp is absent, including existing rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-odo-legacy-"));
    const path = join(dir, "call-friction.sqlite");
    let now = new Date("2026-12-29T08:00:00.000Z");
    const first = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    first.rememberOdometer(VIN, 15000, "live");
    first.close();

    const db = new DatabaseSync(path);
    db.exec("UPDATE last_odometer SET data_at = NULL");
    db.close();

    now = new Date("2026-12-29T08:01:00.000Z");
    const second = new CallFrictionLog(path, () => now, plentyOfDisk, () => false);
    second.rememberOdometer(VIN, 14900, "cached");
    expect(second.lastOdometer(VIN)?.miles).toBe(15000);
    second.rememberOdometer(VIN, 15010, "live", Date.parse("2026-12-29T07:59:50.000Z"));
    expect(second.lastOdometer(VIN)?.miles).toBe(15010);
    second.close();
  });

  it("creates the HMAC key with exclusive create so concurrent first runs share one complete key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tfm-hmac-race-"));
    const keyPath = join(dir, "call-friction.key");
    const script = `
      import { loadOrCreateHashKey } from ${JSON.stringify(join(process.cwd(), "src/call-friction-log.ts"))};
      const key = loadOrCreateHashKey(${JSON.stringify(keyPath)});
      process.stdout.write(key.toString("hex"));
    `;
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(join(process.cwd(), "node_modules/.bin/tsx"), ["--input-type=module", "-e", script], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) {
            resolve(out);
          } else {
            reject(new Error(err || `exit ${code}`));
          }
        });
      });
    const [left, right] = await Promise.all([run(), run()]);
    expect(left).toBe(right);
    expect(left).toHaveLength(HASH_KEY_BYTES * 2);
    const stored = await readFile(keyPath);
    expect(stored.toString("hex")).toBe(left);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    expect(loadOrCreateHashKey(keyPath).toString("hex")).toBe(left);
  });
});
