import { snapshotDataIsFresh } from "../freshness.js";
import { elapsedMs } from "../latency.js";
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
  options: { stateIsFresh?: boolean; resolveStartedAt?: number } = {},
): Promise<unknown> {
  const command = COMMANDS.find((item) => item.name === name);
  if (!command) {
    throw new AppError("unknown_command", `No command named '${name}'.`);
  }

  const started = options.resolveStartedAt ?? Date.now();
  const resolveMs = options.resolveStartedAt === undefined ? 0 : elapsedMs(options.resolveStartedAt);
  let precheckMs = 0;
  let upstreamMs = 0;

  if (name === "wake_up") {
    const precheckStarted = Date.now();
    const live = options.stateIsFresh ? vehicle : await runtime.client.resolveVehicle(vehicle.vin, { fresh: true });
    precheckMs = elapsedMs(precheckStarted);
    if (live.state === "online") {
      runtime.latency.record({
        tool: name,
        resolve_ms: resolveMs,
        precheck_ms: precheckMs,
        upstream_ms: 0,
        total_ms: elapsedMs(started),
      });
      return { skipped: true, reason: "already_online", vehicle: live };
    }
    const upstreamStarted = Date.now();
    const result = await runtime.client.wakeUp(live.vin);
    upstreamMs = elapsedMs(upstreamStarted);
    runtime.latency.record({
      tool: name,
      resolve_ms: resolveMs,
      precheck_ms: precheckMs,
      upstream_ms: upstreamMs,
      total_ms: elapsedMs(started),
    });
    return maybeVerify(runtime, live, args, { vehicle: live, result });
  }

  const precheckStarted = Date.now();
  const skip = maybeSkipRedundant(runtime, vehicle, name);
  if (skip) {
    runtime.latency.record({
      tool: name,
      resolve_ms: resolveMs,
      precheck_ms: elapsedMs(precheckStarted),
      upstream_ms: 0,
      total_ms: elapsedMs(started),
    });
    return skip;
  }

  if (name === "actuate_trunk") {
    const trunkSkip = await skipIfTrunkIntentSatisfied(runtime, vehicle, args);
    if (trunkSkip) {
      runtime.latency.record({
        tool: name,
        resolve_ms: resolveMs,
        precheck_ms: elapsedMs(precheckStarted),
        upstream_ms: 0,
        total_ms: elapsedMs(started),
      });
      return trunkSkip;
    }
  }
  precheckMs = elapsedMs(precheckStarted);

  const body = command.toBody(args);
  const upstreamStarted = Date.now();
  const result = await runtime.client.sendCommand(vehicle.vin, command.apiCommand, body, {
    restOnly: command.restOnly,
  });
  upstreamMs = elapsedMs(upstreamStarted);
  runtime.latency.record({
    tool: name,
    resolve_ms: resolveMs,
    precheck_ms: precheckMs,
    upstream_ms: upstreamMs,
    total_ms: elapsedMs(started),
  });
  return maybeVerify(runtime, vehicle, args, { vehicle, result });
}

function maybeSkipRedundant(
  runtime: Runtime,
  vehicle: VehicleSummary,
  name: string,
): unknown | undefined {
  if (!SKIPPABLE.has(name)) {
    return undefined;
  }
  const snapshot = localFreshSnapshot(runtime, vehicle);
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
  const snapshot = await trunkSnapshot(runtime, vehicle);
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

// actuate_trunk toggles, so an intent needs known state even at the cost of an unbilled cached read.
async function trunkSnapshot(runtime: Runtime, vehicle: VehicleSummary): Promise<ServedSnapshot | null> {
  try {
    const snapshot = await ensureFreshSnapshot(runtime, vehicle, { allowLive: false });
    return snapshotDataIsFresh(snapshot, runtime.config, new Date()) ? snapshot : null;
  } catch {
    return localFreshSnapshot(runtime, vehicle);
  }
}

function localFreshSnapshot(runtime: Runtime, vehicle: VehicleSummary): ServedSnapshot | null {
  const snapshot = runtime.snapshots.serve(vehicle.vin, runtime.config);
  if (snapshot && snapshotDataIsFresh(snapshot, runtime.config, new Date()) && !snapshot.error) {
    return snapshot;
  }
  return null;
}
