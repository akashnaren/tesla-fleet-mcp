import { stdout } from "node:process";
import { readFlag } from "./cli-flags.js";
import type { Runtime } from "./runtime.js";
import { isSnapshotLockTimeout } from "./snapshot-store.js";
import { AppError } from "./types.js";

export async function runOdometerCli(runtime: Runtime, argv: string[]): Promise<void> {
  runtime.snapshots.setLockWait("blocking");
  runtime.callLog.setBusyTimeoutMs(5_000);
  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case "reset":
      await resetOdometer(runtime, rest);
      return;
    case "help":
    case undefined:
      printHelp();
      return;
    default:
      throw new AppError("unknown_odometer_command", `Unknown odometer command '${subcommand}'. Use odometer help.`);
  }
}

async function resetOdometer(runtime: Runtime, args: string[]): Promise<void> {
  if (runtime.config.readOnly) {
    throw new AppError("read_only", "This server is read-only. Unset TESLA_READ_ONLY to allow writes.");
  }
  if (!args.includes("--reset")) {
    throw new AppError(
      "odometer_reset_required",
      "Refusing to replace the stored odometer without --reset. Cached reads never trigger this path.",
    );
  }
  const miles = parsePlainDecimalMiles(readFlag(args, "--miles"));
  const vehicle = readFlag(args, "--vehicle")?.trim();
  if (!vehicle) {
    throw new AppError("vehicle_required", "Pass --vehicle with the VIN to reset.");
  }
  const selected = await runtime.client.resolveVehicle(vehicle);
  const stored = runtime.callLog.overrideOdometer(selected.vin, miles);
  await runtime.snapshots.load({ persistRewrite: false });
  runtime.snapshots.invalidateOdometer(selected.vin);
  await runtime.snapshots.flush();
  const persistError = runtime.snapshots.consumePersistError();
  stdout.write(`stored_odometer_miles=${stored.miles}\n`);
  stdout.write(`odometer_recorded_at=${stored.recorded_at}\n`);
  if (isSnapshotLockTimeout(persistError)) {
    stdout.write("The reset was saved. The snapshot file will catch up on the next snapshot write or restart.\n");
    stdout.write(`${JSON.stringify({ snapshot: "deferred" })}\n`);
    throw new AppError(
      "snapshot_deferred",
      "The reset was saved. The snapshot file will catch up on the next snapshot write or restart.",
    );
  }
  if (persistError) {
    throw persistError;
  }
  stdout.write(`${JSON.stringify({ snapshot: "written" })}\n`);
  stdout.write("Cached and live reads did not change this value. Use this command only after a genuine cluster replacement.\n");
}

function parsePlainDecimalMiles(raw: string | undefined): number {
  if (typeof raw !== "string" || raw !== raw.trim() || !/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new AppError("invalid_odometer", "Pass --miles with a plain decimal greater than or equal to 0.");
  }
  const miles = Number(raw);
  if (!Number.isFinite(miles) || miles < 0) {
    throw new AppError("invalid_odometer", "Pass --miles with a plain decimal greater than or equal to 0.");
  }
  return miles;
}

function printHelp(): void {
  stdout.write(`Tesla Fleet odometer helper

Usage:
  tesla-fleet-mcp odometer reset --reset --vehicle VIN --miles MILES

--reset is required. This writes the local last-odometer store so a genuinely
lower reading can replace a stored high value. Cached reads never call it.
`);
}
