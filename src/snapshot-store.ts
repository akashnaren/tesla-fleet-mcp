import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readJsonFile, writeFileAtomicSync } from "./atomic-json.js";
import { snapshotAgeMs, snapshotDataAgeMs, snapshotDataIsFresh, teslaTimestampMs } from "./freshness.js";
import { logError } from "./logger.js";
import { pollerIntervalMs } from "./poller-schedule.js";
import type { AppConfig, VehicleSummary } from "./types.js";
import { labeledUnitsFromSnapshot, type LabeledUnits } from "./units.js";

type CachedBlockName = "charge_state" | "climate_state" | "gui_settings" | "vehicle_state" | "tpms";

const TPMS_TIME_FIELDS = [
  "tpms_last_seen_pressure_time_fl",
  "tpms_last_seen_pressure_time_fr",
  "tpms_last_seen_pressure_time_rl",
  "tpms_last_seen_pressure_time_rr",
] as const;

export interface VehicleSnapshot {
  vin: string;
  display_name: string;
  vehicle_state_summary: string;
  fetched_at: string;
  source: "vehicle_data_cached";
  block_timestamps: Record<CachedBlockName, number | null>;
  tpms_timestamp: number | null;
  tpms_last_seen_pressure_time_fl: number | null;
  tpms_last_seen_pressure_time_fr: number | null;
  tpms_last_seen_pressure_time_rl: number | null;
  tpms_last_seen_pressure_time_rr: number | null;
  charge_state: unknown;
  climate_state: unknown;
  gui_settings: unknown;
  vehicle_state: unknown;
  locked: unknown;
  charging_state: unknown;
  odometer_miles: number | null;
  odometer_source: "cached" | "last_live" | "overridden" | null;
  odometer_recorded_at: string | null;
  error: { code: string; message: string } | null;
}

export interface ServedSnapshot extends VehicleSnapshot {
  age_ms: number;
  cache_age_ms: number;
  odometer_age_ms: number | null;
  stale: boolean;
  cadence_ms: number;
  units: LabeledUnits;
}

export interface LastOdometerReading {
  miles: number;
  recorded_at: string;
  source?: string;
}

const DEFAULT_SNAPSHOT_MAX = 64;
const SNAPSHOT_FILE_MODE = 0o600;
const SNAPSHOT_LOCK_TIMEOUT_MS = 5_000;
export const SNAPSHOT_LOCK_TIMEOUT = "Timed out waiting for the snapshot file lock.";
export const SNAPSHOT_DEFERRED_EXIT_CODE = 3;

interface SnapshotFileShape {
  snapshots?: VehicleSnapshot[];
}

export class SnapshotStore {
  private readonly snapshots = new Map<string, VehicleSnapshot>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();
  private lastPersistError: unknown;
  private lastOdometer: ((vin: string) => LastOdometerReading | undefined) | undefined;
  private lastResetAt: ((vin: string) => string | undefined) | undefined;
  private lockWait: "async" | "blocking" = "async";
  private lastSnapshotWrite: "written" | "deferred" | undefined;

  constructor(
    private readonly maxEntries = DEFAULT_SNAPSHOT_MAX,
    private readonly path?: string,
    private lockDatabasePath?: string,
  ) {}

  setWriteLockDatabase(path: string | undefined): void {
    this.lockDatabasePath = path;
  }

  setLockWait(mode: "async" | "blocking"): void {
    this.lockWait = mode;
  }

  snapshotWriteStatus(): "written" | "deferred" | undefined {
    return this.lastSnapshotWrite;
  }

  setOdometerLookup(lookup: (vin: string) => LastOdometerReading | undefined): void {
    this.lastOdometer = lookup;
  }

  setResetLookup(lookup: (vin: string) => string | undefined): void {
    this.lastResetAt = lookup;
  }

  async load(options: { persistRewrite?: boolean } = {}): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    if (!this.path) {
      return;
    }
    await removeLeftoverSnapshotLockFiles(this.path);
    const parsed = await readJsonFile<SnapshotFileShape>(this.path);
    if (!parsed.ok || !Array.isArray(parsed.value.snapshots)) {
      return;
    }
    let rewritten = false;
    for (const snapshot of parsed.value.snapshots) {
      if (isVehicleSnapshot(snapshot)) {
        this.set(snapshot, false);
        const stored = this.get(snapshot.vin);
        if (stored && snapshotOdometerChanged(snapshot, stored)) {
          rewritten = true;
        }
      }
    }
    if (rewritten && options.persistRewrite !== false) {
      await this.persist();
    }
  }

  set(snapshot: VehicleSnapshot, persist = true): void {
    const reconciled = this.withLastOdometer(snapshot);
    const key = reconciled.vin.toUpperCase();
    if (this.snapshots.has(key)) {
      this.snapshots.delete(key);
    }
    this.snapshots.set(key, reconciled);
    while (this.snapshots.size > this.maxEntries) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.snapshots.delete(oldest);
    }
    if (persist) {
      void this.persist();
    }
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  consumePersistError(): unknown {
    const error = this.lastPersistError;
    this.lastPersistError = undefined;
    return error;
  }

  private async persist(): Promise<void> {
    if (!this.path) {
      return;
    }
    const path = this.path;
    const run = this.writeChain.then(async () => {
      await withSnapshotSqliteLock(this.lockDatabasePath ?? defaultLockDatabasePath(path), this.lockWait, () => {
        this.mergeDiskSnapshotsSync(path);
        writeFileAtomicSync(path, `${JSON.stringify({ snapshots: this.list() }, null, 2)}\n`, SNAPSHOT_FILE_MODE);
        chmodSync(path, SNAPSHOT_FILE_MODE);
        removeLeftoverSnapshotLockFilesSync(path);
      });
    });
    this.writeChain = run.then(
      () => {
        this.lastPersistError = undefined;
        this.lastSnapshotWrite = "written";
      },
      (error) => {
        this.lastPersistError = error;
        this.lastSnapshotWrite = isSnapshotLockTimeout(error) ? "deferred" : this.lastSnapshotWrite;
        logError(`Snapshot persist skipped: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    await this.writeChain;
  }

  private mergeDiskSnapshotsSync(path: string): void {
    let parsed: SnapshotFileShape;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as SnapshotFileShape;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      return;
    }
    if (!Array.isArray(parsed.snapshots)) {
      return;
    }
    for (const diskSnapshot of parsed.snapshots) {
      if (!isVehicleSnapshot(diskSnapshot)) {
        continue;
      }
      const memory = this.get(diskSnapshot.vin);
      const chosen = !memory || snapshotFetchedAtMs(diskSnapshot) > snapshotFetchedAtMs(memory) ? diskSnapshot : memory;
      const reconciled = this.withLastOdometer(chosen);
      const key = reconciled.vin.toUpperCase();
      this.snapshots.set(key, reconciled);
    }
    while (this.snapshots.size > this.maxEntries) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.snapshots.delete(oldest);
    }
  }

  size(): number {
    return this.snapshots.size;
  }

  get(vin: string): VehicleSnapshot | undefined {
    return this.snapshots.get(vin.trim().toUpperCase());
  }

  invalidateOdometer(vin: string): void {
    const snapshot = this.get(vin);
    if (!snapshot) {
      return;
    }
    const vehicleState = asRecord(snapshot.vehicle_state);
    this.set({
      ...snapshot,
      vehicle_state: vehicleState ? { ...vehicleState, odometer: null } : snapshot.vehicle_state,
      odometer_miles: null,
      odometer_source: null,
      odometer_recorded_at: null,
    });
  }

  list(): VehicleSnapshot[] {
    return [...this.snapshots.values()];
  }

  serve(vin: string, config: AppConfig, now = new Date()): ServedSnapshot | undefined {
    const snapshot = this.get(vin);
    if (!snapshot) {
      return undefined;
    }
    const reconciled = this.withLastOdometer(snapshot);
    if (snapshotOdometerChanged(snapshot, reconciled)) {
      this.set(reconciled);
    }
    return serveSnapshot(reconciled, config, now);
  }

  serveAll(config: AppConfig, now = new Date()): ServedSnapshot[] {
    return this.list().map((snapshot) => {
      const reconciled = this.withLastOdometer(snapshot);
      if (snapshotOdometerChanged(snapshot, reconciled)) {
        this.set(reconciled);
      }
      return serveSnapshot(reconciled, config, now);
    });
  }

  private withLastOdometer(snapshot: VehicleSnapshot): VehicleSnapshot {
    return overlayLastLiveOdometer(
      snapshot,
      this.lastOdometer?.(snapshot.vin),
      this.lastResetAt?.(snapshot.vin),
    );
  }
}

export function snapshotFromCachedResponse(
  vehicle: VehicleSummary,
  data: unknown,
  fetchedAt: Date,
): VehicleSnapshot {
  const response = extractResponse(data);
  const record = response && typeof response === "object" ? (response as Record<string, unknown>) : {};
  const charge = asRecord(record.charge_state);
  const vehicleState = asRecord(record.vehicle_state);
  const tpmsTimestamp = tpmsTimestampFromVehicleState(vehicleState);
  const tpmsTimes = tpmsLastSeenFromVehicleState(vehicleState);
  const odometer = numberOrNull(vehicleState?.odometer);
  return {
    vin: vehicle.vin,
    display_name: vehicle.display_name,
    vehicle_state_summary: vehicle.state,
    fetched_at: fetchedAt.toISOString(),
    source: "vehicle_data_cached",
    block_timestamps: {
      charge_state: blockTimestamp(record.charge_state),
      climate_state: blockTimestamp(record.climate_state),
      gui_settings: blockTimestamp(record.gui_settings),
      vehicle_state: blockTimestamp(record.vehicle_state),
      tpms: tpmsTimestamp,
    },
    tpms_timestamp: tpmsTimestamp,
    ...tpmsTimes,
    charge_state: record.charge_state ?? null,
    climate_state: record.climate_state ?? null,
    gui_settings: record.gui_settings ?? null,
    vehicle_state: record.vehicle_state ?? null,
    locked: vehicleState?.locked ?? null,
    charging_state: charge?.charging_state ?? null,
    odometer_miles: odometer,
    odometer_source: odometer === null ? null : "cached",
    odometer_recorded_at: odometer === null ? null : fetchedAt.toISOString(),
    error: null,
  };
}

export function snapshotFromError(
  vehicle: VehicleSummary,
  fetchedAt: Date,
  code: string,
  message: string,
): VehicleSnapshot {
  return {
    vin: vehicle.vin,
    display_name: vehicle.display_name,
    vehicle_state_summary: vehicle.state,
    fetched_at: fetchedAt.toISOString(),
    source: "vehicle_data_cached",
    block_timestamps: {
      charge_state: null,
      climate_state: null,
      gui_settings: null,
      vehicle_state: null,
      tpms: null,
    },
    tpms_timestamp: null,
    tpms_last_seen_pressure_time_fl: null,
    tpms_last_seen_pressure_time_fr: null,
    tpms_last_seen_pressure_time_rl: null,
    tpms_last_seen_pressure_time_rr: null,
    charge_state: null,
    climate_state: null,
    gui_settings: null,
    vehicle_state: null,
    locked: null,
    charging_state: null,
    odometer_miles: null,
    odometer_source: null,
    odometer_recorded_at: null,
    error: { code, message },
  };
}

export function serveSnapshot(snapshot: VehicleSnapshot, config: AppConfig, now: Date): ServedSnapshot {
  const cadenceMs = pollerIntervalMs(now, config.pollerDayIntervalMs, config.pollerNightIntervalMs);
  const normalized = normalizeSnapshot(snapshot);
  return {
    ...normalized,
    age_ms: snapshotDataAgeMs(normalized, now),
    cache_age_ms: snapshotAgeMs(normalized.fetched_at, now),
    odometer_age_ms: odometerAgeMs(normalized.odometer_recorded_at, now),
    stale: !snapshotDataIsFresh(normalized, config, now),
    cadence_ms: cadenceMs,
    units: labeledUnitsFromSnapshot(normalized),
  };
}

export function overlayLastLiveOdometer(
  snapshot: VehicleSnapshot,
  lastLive: LastOdometerReading | undefined,
  resetAt?: string,
): VehicleSnapshot {
  if (!lastLive) {
    return snapshot;
  }
  const vehicleState = asRecord(snapshot.vehicle_state) ?? {};
  const source = overlayOdometerSource(lastLive.source);
  const snapshotMiles = snapshot.odometer_miles ?? numberOrNull(vehicleState.odometer);
  const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
  const recordedMs = snapshot.odometer_recorded_at ? Date.parse(snapshot.odometer_recorded_at) : Number.NaN;
  const resetIsNewer = Number.isFinite(resetMs) && (!Number.isFinite(recordedMs) || recordedMs < resetMs);
  if (
    snapshotMiles === lastLive.miles &&
    vehicleState.odometer === lastLive.miles &&
    snapshot.odometer_source === source &&
    snapshot.odometer_recorded_at === lastLive.recorded_at &&
    !resetIsNewer
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    vehicle_state: { ...vehicleState, odometer: lastLive.miles },
    odometer_miles: lastLive.miles,
    odometer_source: source,
    odometer_recorded_at: lastLive.recorded_at,
  };
}

function overlayOdometerSource(source: string | undefined): "cached" | "last_live" | "overridden" {
  if (source === "cached") {
    return "cached";
  }
  if (source === "override") {
    return "overridden";
  }
  return "last_live";
}

function snapshotFetchedAtMs(snapshot: VehicleSnapshot): number {
  const parsed = Date.parse(snapshot.fetched_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

function defaultLockDatabasePath(snapshotPath: string): string {
  return join(dirname(snapshotPath), "call-friction.sqlite");
}

async function withSnapshotSqliteLock(
  lockDatabasePath: string,
  mode: "async" | "blocking",
  fn: () => void,
): Promise<void> {
  if (mode === "blocking") {
    runSnapshotSqliteLock(lockDatabasePath, SNAPSHOT_LOCK_TIMEOUT_MS, fn, true);
    return;
  }
  const started = Date.now();
  let delayMs = 10;
  while (true) {
    try {
      runSnapshotSqliteLock(lockDatabasePath, 0, fn, false);
      return;
    } catch (error) {
      if (!isSqliteBusy(error) && !isSnapshotLockTimeout(error)) {
        throw error;
      }
      const elapsed = Date.now() - started;
      if (elapsed >= SNAPSHOT_LOCK_TIMEOUT_MS) {
        throw new Error(SNAPSHOT_LOCK_TIMEOUT);
      }
      const jitterMs = delayMs + Math.floor(Math.random() * delayMs);
      const waitMs = Math.min(jitterMs, SNAPSHOT_LOCK_TIMEOUT_MS - elapsed);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs);
      });
      delayMs = Math.min(delayMs * 2, 200);
    }
  }
}

function runSnapshotSqliteLock(
  lockDatabasePath: string,
  busyTimeoutMs: number,
  fn: () => void,
  mapBusyToTimeout: boolean,
): void {
  mkdirSync(dirname(lockDatabasePath), { recursive: true });
  const db = new DatabaseSync(lockDatabasePath);
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs};`);
    chmodSync(lockDatabasePath, SNAPSHOT_FILE_MODE);
    try {
      db.exec("BEGIN IMMEDIATE;");
    } catch (error) {
      if (isSqliteBusy(error) && mapBusyToTimeout) {
        throw new Error(SNAPSHOT_LOCK_TIMEOUT);
      }
      throw error;
    }
    try {
      fn();
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // The connection may already be closed after a failed commit.
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? String((error as { code?: unknown }).code) : "";
  const message = error instanceof Error ? error.message : String(error);
  return code.includes("BUSY") || code.includes("LOCKED") || /database is locked/i.test(message);
}

async function removeLeftoverSnapshotLockFiles(path: string): Promise<void> {
  removeLeftoverSnapshotLockFilesSync(path);
  await unlink(`${path}.lock`).catch(() => undefined);
}

function removeLeftoverSnapshotLockFilesSync(path: string): void {
  for (const leftover of [`${path}.lock`, `${path}.lock.reclaim`]) {
    try {
      if (existsSync(leftover)) {
        unlinkSync(leftover);
      }
    } catch {
      // A leftover lock file from an older version is ignored if it cannot be removed.
    }
  }
}

export function isSnapshotLockTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === SNAPSHOT_LOCK_TIMEOUT;
}

function snapshotOdometerChanged(before: VehicleSnapshot, after: VehicleSnapshot): boolean {
  const beforeState = asRecord(before.vehicle_state);
  const afterState = asRecord(after.vehicle_state);
  return (
    before.odometer_miles !== after.odometer_miles ||
    before.odometer_source !== after.odometer_source ||
    before.odometer_recorded_at !== after.odometer_recorded_at ||
    beforeState?.odometer !== afterState?.odometer
  );
}

export function snapshotFingerprint(snapshot: VehicleSnapshot): string {
  return JSON.stringify({
    vin: snapshot.vin,
    charge_state: snapshot.charge_state,
    climate_state: snapshot.climate_state,
    gui_settings: snapshot.gui_settings,
    vehicle_state: snapshot.vehicle_state,
    locked: snapshot.locked,
    charging_state: snapshot.charging_state,
    block_timestamps: snapshot.block_timestamps,
    tpms_timestamp: snapshot.tpms_timestamp,
    odometer_miles: snapshot.odometer_miles,
    error: snapshot.error,
  });
}

function normalizeSnapshot(snapshot: VehicleSnapshot): VehicleSnapshot {
  const vehicleState = asRecord(snapshot.vehicle_state);
  const tpmsTimestamp = snapshot.tpms_timestamp ?? tpmsTimestampFromVehicleState(vehicleState);
  const tpmsTimes = tpmsLastSeenFromVehicleState(vehicleState);
  const odometer = snapshot.odometer_miles ?? numberOrNull(vehicleState?.odometer);
  return {
    ...snapshot,
    block_timestamps: {
      charge_state: snapshot.block_timestamps?.charge_state ?? null,
      climate_state: snapshot.block_timestamps?.climate_state ?? null,
      gui_settings: snapshot.block_timestamps?.gui_settings ?? null,
      vehicle_state: snapshot.block_timestamps?.vehicle_state ?? null,
      tpms: snapshot.block_timestamps?.tpms ?? tpmsTimestamp,
    },
    tpms_timestamp: tpmsTimestamp,
    tpms_last_seen_pressure_time_fl: snapshot.tpms_last_seen_pressure_time_fl ?? tpmsTimes.tpms_last_seen_pressure_time_fl,
    tpms_last_seen_pressure_time_fr: snapshot.tpms_last_seen_pressure_time_fr ?? tpmsTimes.tpms_last_seen_pressure_time_fr,
    tpms_last_seen_pressure_time_rl: snapshot.tpms_last_seen_pressure_time_rl ?? tpmsTimes.tpms_last_seen_pressure_time_rl,
    tpms_last_seen_pressure_time_rr: snapshot.tpms_last_seen_pressure_time_rr ?? tpmsTimes.tpms_last_seen_pressure_time_rr,
    odometer_miles: odometer,
    odometer_source: snapshot.odometer_source ?? (odometer === null ? null : "cached"),
    odometer_recorded_at: snapshot.odometer_recorded_at ?? (odometer === null ? null : snapshot.fetched_at),
  };
}

function tpmsLastSeenFromVehicleState(vehicleState: Record<string, unknown> | undefined): {
  tpms_last_seen_pressure_time_fl: number | null;
  tpms_last_seen_pressure_time_fr: number | null;
  tpms_last_seen_pressure_time_rl: number | null;
  tpms_last_seen_pressure_time_rr: number | null;
} {
  return {
    tpms_last_seen_pressure_time_fl: numberOrNull(vehicleState?.tpms_last_seen_pressure_time_fl),
    tpms_last_seen_pressure_time_fr: numberOrNull(vehicleState?.tpms_last_seen_pressure_time_fr),
    tpms_last_seen_pressure_time_rl: numberOrNull(vehicleState?.tpms_last_seen_pressure_time_rl),
    tpms_last_seen_pressure_time_rr: numberOrNull(vehicleState?.tpms_last_seen_pressure_time_rr),
  };
}

function odometerAgeMs(recordedAt: string | null, now: Date): number | null {
  if (!recordedAt) {
    return null;
  }
  const recorded = Date.parse(recordedAt);
  if (!Number.isFinite(recorded)) {
    return null;
  }
  return Math.max(0, now.getTime() - recorded);
}

export function tpmsTimestampFromVehicleState(vehicleState: Record<string, unknown> | undefined): number | null {
  if (!vehicleState) {
    return null;
  }
  const times: number[] = [];
  for (const field of TPMS_TIME_FIELDS) {
    const value = vehicleState[field];
    if (typeof value === "number") {
      const ms = teslaTimestampMs(value);
      if (ms !== null) {
        times.push(ms);
      }
    }
  }
  if (times.length === 0) {
    return null;
  }
  return Math.min(...times);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractResponse(data: unknown): unknown {
  if (data && typeof data === "object" && "response" in data) {
    return (data as { response: unknown }).response;
  }
  return data;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isVehicleSnapshot(value: unknown): value is VehicleSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<VehicleSnapshot>;
  return typeof record.vin === "string" && typeof record.fetched_at === "string" && record.source === "vehicle_data_cached";
}

function blockTimestamp(value: unknown): number | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  const timestamp = record.timestamp;
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : null;
}
