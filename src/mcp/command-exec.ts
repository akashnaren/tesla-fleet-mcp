import { snapshotDataIsFresh } from "../freshness.js";
import { ensureFreshSnapshot, fetchCachedVehicleData } from "../live-reads.js";
import type { Runtime } from "../runtime.js";
import type { ServedSnapshot } from "../snapshot-store.js";
import { AppError, type VehicleSummary } from "../types.js";
import { extractCachedFields } from "./cached-fields.js";
import { COMMANDS } from "./commands.js";

const SKIPPABLE = new Set(["door_lock", "door_unlock", "charge_start", "charge_stop"]);

export async function executeVehicleCommand(
  runtime: Runtime,
  vehicle: VehicleSummary,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const command = COMMANDS.find((item) => item.name === name);
  if (!command) {
    throw new AppError("unknown_command", `No command named '${name}'.`);
  }

  if (name === "wake_up") {
    const live = await runtime.client.resolveVehicle(vehicle.vin, { fresh: true, access: "select" });
    if (live.state === "online") {
      return { skipped: true, reason: "already_online", vehicle: live };
    }
    const result = await runtime.client.wakeUp(live.vin);
    return maybeVerify(runtime, live, args, { vehicle: live, result });
  }

  const skip = await maybeSkipRedundant(runtime, vehicle, name);
  if (skip) {
    return skip;
  }

  if (name === "actuate_trunk") {
    const trunkSkip = await skipIfTrunkIntentSatisfied(runtime, vehicle, args);
    if (trunkSkip) {
      return trunkSkip;
    }
  }

  const body = command.toBody(args);
  const result = await runtime.client.sendCommand(vehicle.vin, command.apiCommand, body);
  return maybeVerify(runtime, vehicle, args, { vehicle, result });
}

async function maybeSkipRedundant(
  runtime: Runtime,
  vehicle: VehicleSummary,
  name: string,
): Promise<unknown | undefined> {
  if (!SKIPPABLE.has(name)) {
    return undefined;
  }
  const snapshot = await safeSnapshot(runtime, vehicle);
  if (!snapshot) {
    return undefined;
  }
  const fields = extractCachedFields(snapshot);
  if (name === "door_lock" && fields.locked === true) {
    return { skipped: true, reason: "already_locked", vehicle };
  }
  if (name === "door_unlock" && fields.locked === false) {
    return { skipped: true, reason: "already_unlocked", vehicle };
  }
  const charging = fields.charging_state?.toLowerCase();
  if (name === "charge_start" && (charging === "charging" || charging === "starting")) {
    return { skipped: true, reason: "already_charging", vehicle };
  }
  if (name === "charge_stop" && charging !== undefined && charging !== "charging" && charging !== "starting") {
    return { skipped: true, reason: "already_stopped", vehicle };
  }
  return undefined;
}

async function skipIfTrunkIntentSatisfied(
  runtime: Runtime,
  vehicle: VehicleSummary,
  args: Record<string, unknown>,
): Promise<unknown | undefined> {
  const intent = args.intent;
  if (intent !== "open" && intent !== "close") {
    return undefined;
  }
  const snapshot = await safeSnapshot(runtime, vehicle);
  const fields = snapshot ? extractCachedFields(snapshot) : null;
  const open = fields ? (args.which_trunk === "front" ? fields.frunk_open : fields.trunk_open) : null;
  if (open === null) {
    throw new AppError(
      "trunk_state_unknown",
      "Trunk state is unknown, so a blind toggle is refused. Omit intent to force a toggle.",
    );
  }
  if (intent === "open" && open === true) {
    return { skipped: true, reason: "already_open", vehicle };
  }
  if (intent === "close" && open === false) {
    return { skipped: true, reason: "already_closed", vehicle };
  }
  return undefined;
}

async function maybeVerify(
  runtime: Runtime,
  vehicle: VehicleSummary,
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<unknown> {
  if (args.verify !== true) {
    return payload;
  }
  try {
    const snapshot = await fetchCachedVehicleData(runtime, vehicle);
    return { ...payload, verification: snapshot };
  } catch (error) {
    return {
      ...payload,
      verification: {
        error: error instanceof AppError ? error.code : "cached_data_missing",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function safeSnapshot(runtime: Runtime, vehicle: VehicleSummary): Promise<ServedSnapshot | null> {
  try {
    const snapshot = await ensureFreshSnapshot(runtime, vehicle, { allowLive: false });
    return snapshotDataIsFresh(snapshot, runtime.config, new Date()) ? snapshot : null;
  } catch {
    const fallback = runtime.snapshots.serve(vehicle.vin, runtime.config);
    if (fallback && snapshotDataIsFresh(fallback, runtime.config, new Date()) && !fallback.error) {
      return fallback;
    }
    return null;
  }
}
