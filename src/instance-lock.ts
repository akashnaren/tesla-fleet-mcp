import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Runtime } from "./runtime.js";
import { AppError, type AppConfig } from "./types.js";

const INSTANCE_LOCK_FILE = "instance-lock.sqlite";
const INSTANCE_LOCK_MODE = 0o600;

export interface InstanceLock {
  path: string;
  db: DatabaseSync;
}

const heldLocks = new WeakMap<Runtime, InstanceLock>();

export function serverDataDir(config: AppConfig): string | undefined {
  if (config.tokensFile) {
    return dirname(config.tokensFile);
  }
  if (config.snapshotFile) {
    return dirname(config.snapshotFile);
  }
  if (config.telemetryBudgetFile) {
    return dirname(config.telemetryBudgetFile);
  }
  return undefined;
}

export function acquireServerInstanceLock(dataDir: string): InstanceLock {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, INSTANCE_LOCK_FILE);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=0;");
    db.exec("PRAGMA journal_mode=DELETE;");
    db.exec("CREATE TABLE IF NOT EXISTS instance_lock (id INTEGER PRIMARY KEY);");
    chmodSync(path, INSTANCE_LOCK_MODE);
    db.exec("BEGIN IMMEDIATE;");
    return { path, db };
  } catch (error) {
    try {
      db.close();
    } catch {
      // The connection may already be unusable after a failed lock.
    }
    if (isSqliteBusy(error)) {
      throw new AppError(
        "instance_locked",
        "Another tesla-fleet-mcp server is already running on this data dir.",
      );
    }
    throw error;
  }
}

export function releaseServerInstanceLock(lock: InstanceLock): void {
  try {
    lock.db.exec("ROLLBACK;");
  } catch {
    // The connection may already be closed after process teardown.
  }
  try {
    lock.db.close();
  } catch {
    // Closing a dead connection is enough; SQLite already released the lock.
  }
}

export function canRunTelemetryStopRound(config: AppConfig): boolean {
  return config.transport === "http" || config.longevityEnabled || Boolean(config.telemetryMqttUrl);
}

export function shouldHoldServerInstanceLock(config: AppConfig): boolean {
  return canRunTelemetryStopRound(config);
}

export function runtimeHoldsServerInstanceLock(runtime: Runtime): boolean {
  return heldLocks.has(runtime);
}

export function ensureTelemetryStopRoundLock(runtime: Runtime): boolean {
  if (!canRunTelemetryStopRound(runtime.config)) {
    return true;
  }
  if (runtimeHoldsServerInstanceLock(runtime)) {
    return true;
  }
  const dataDir = serverDataDir(runtime.config);
  if (!dataDir) {
    return true;
  }
  try {
    holdServerInstanceLock(runtime);
    return runtimeHoldsServerInstanceLock(runtime);
  } catch {
    return false;
  }
}

export function holdServerInstanceLock(runtime: Runtime): void {
  if (!shouldHoldServerInstanceLock(runtime.config)) {
    return;
  }
  const dataDir = serverDataDir(runtime.config);
  if (!dataDir) {
    return;
  }
  heldLocks.set(runtime, acquireServerInstanceLock(dataDir));
}

export function releaseHeldServerInstanceLock(runtime: Runtime): void {
  const lock = heldLocks.get(runtime);
  if (!lock) {
    return;
  }
  heldLocks.delete(runtime);
  releaseServerInstanceLock(lock);
}

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? String((error as { code?: unknown }).code) : "";
  const message = error instanceof Error ? error.message : String(error);
  return code.includes("BUSY") || code.includes("LOCKED") || /database is locked/i.test(message);
}
