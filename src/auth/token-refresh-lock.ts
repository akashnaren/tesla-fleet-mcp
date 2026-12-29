import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const REFRESH_LOCK_FILE = "token-refresh-lock.sqlite";
const REFRESH_LOCK_MODE = 0o600;
export const TOKEN_REFRESH_LOCK_TIMEOUT_MS = 5_000;
const heldRefreshLock = new AsyncLocalStorage<true>();

export async function withTokenRefreshLock<T>(tokensFile: string, fn: () => Promise<T>): Promise<T> {
  if (heldRefreshLock.getStore()) {
    return fn();
  }
  const lockPath = join(dirname(tokensFile), REFRESH_LOCK_FILE);
  const started = Date.now();
  let delayMs = 10;
  while (true) {
    const held = tryAcquireRefreshLock(lockPath);
    if (held) {
      try {
        return await heldRefreshLock.run(true, fn);
      } finally {
        releaseRefreshLock(held);
      }
    }
    const elapsed = Date.now() - started;
    if (elapsed >= TOKEN_REFRESH_LOCK_TIMEOUT_MS) {
      throw new Error("token_refresh_lock_timeout");
    }
    const jitterMs = delayMs + Math.floor(Math.random() * delayMs);
    const waitMs = Math.min(jitterMs, TOKEN_REFRESH_LOCK_TIMEOUT_MS - elapsed);
    await sleep(waitMs);
    delayMs = Math.min(delayMs * 2, 200);
  }
}

function tryAcquireRefreshLock(lockPath: string): DatabaseSync | undefined {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(lockPath);
  try {
    db.exec("PRAGMA busy_timeout=0;");
    db.exec("PRAGMA journal_mode=DELETE;");
    db.exec("CREATE TABLE IF NOT EXISTS token_refresh_lock (id INTEGER PRIMARY KEY);");
    chmodSync(lockPath, REFRESH_LOCK_MODE);
    db.exec("BEGIN IMMEDIATE;");
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // The connection may already be unusable after a failed lock.
    }
    if (isSqliteBusy(error)) {
      return undefined;
    }
    throw error;
  }
}

function releaseRefreshLock(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK;");
  } catch {
    // The connection may already be closed after process teardown.
  }
  try {
    db.close();
  } catch {
    // Closing a dead connection is enough; SQLite already released the lock.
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
