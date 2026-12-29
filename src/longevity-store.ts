import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statfsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isPacificRestWindow, loadOrCreateHashKey } from "./call-friction-log.js";
import { summarizeLongevity, type LongevitySample, type LongevitySummary } from "./longevity-signals.js";
import { logError } from "./logger.js";
import type { Runtime } from "./runtime.js";

export const RAW_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const SIZE_WATERMARK_BYTES = 40 * 1024 * 1024;
export const SIZE_TARGET_BYTES = 35 * 1024 * 1024;
export const SIZE_HARD_CAP_BYTES = 50 * 1024 * 1024;
export const JOURNAL_SIZE_LIMIT_BYTES = 5_242_880;
export const MIN_FREE_BYTES = 500 * 1024 * 1024;
export const MIN_FREE_RATIO = 0.15;
export const INCREMENTAL_VACUUM_PAGES = 32;
export const SIZE_PRUNE_VACUUM_PAGES = 256;

export interface DiskSpace {
  freeBytes: number;
  totalBytes: number;
}

const stores = new WeakMap<Runtime, LongevityStore>();

export class LongevityStore {
  private db: DatabaseSync | undefined;
  private opened = false;
  private hashKey: Buffer | undefined;
  private lastCheckpointDay = "";

  constructor(
    private readonly path: string | undefined,
    private readonly now: () => Date = () => new Date(),
    private readonly diskSpace: (dir: string) => DiskSpace = readDiskSpace,
    private readonly restWindow: (now: Date) => boolean = isPacificRestWindow,
    private readonly keyPath: string | undefined = undefined,
  ) {}

  record(sample: LongevitySample): void {
    try {
      this.open();
      if (!this.db || !this.writesAllowed() || !this.reserveWrite()) {
        return;
      }
      this.db
        .prepare(`INSERT INTO samples (vin_hash, ts, payload) VALUES (?, ?, ?)`)
        .run(
          this.hashVin(sample.vin),
          sample.recorded_at,
          JSON.stringify(sample.ts_source ? { ...sample.fields, ts_source: sample.ts_source } : sample.fields),
        );
      this.restrictDbFiles();
      this.maybeMaintain();
    } catch (error) {
      logError(`Longevity write skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  samplesFor(vin: string, limit = 500): LongevitySample[] {
    try {
      this.open();
      if (!this.db) {
        return [];
      }
      const rows = this.db
        .prepare(`SELECT ts, payload FROM samples WHERE vin_hash = ? ORDER BY id DESC LIMIT ?`)
        .all(this.hashVin(vin), Math.min(2_000, Math.max(1, limit))) as Array<{ ts: string; payload: string }>;
      return rows
        .reverse()
        .map((row) => {
          const parsed = JSON.parse(row.payload) as LongevitySample["fields"] & { ts_source?: unknown };
          const { ts_source: tsSource, ...fields } = parsed;
          return {
            vin: vin.toUpperCase(),
            recorded_at: row.ts,
            ...(tsSource === "receive" ? { ts_source: "receive" as const } : {}),
            fields,
          };
        });
    } catch (error) {
      logError(`Longevity read skipped: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  summaryFor(vin: string): LongevitySummary {
    return summarizeLongevity(vin, this.samplesFor(vin));
  }

  combinedBytes(): number {
    if (!this.path) {
      return 0;
    }
    return fileSize(this.path) + fileSize(`${this.path}-wal`) + fileSize(`${this.path}-shm`);
  }

  maintain(force = false): void {
    try {
      this.open();
      if (!this.db) {
        return;
      }
      const now = this.now();
      if (!force && this.restWindow(now) && this.combinedBytes() <= SIZE_WATERMARK_BYTES) {
        return;
      }
      const cutoff = new Date(now.getTime() - RAW_RETENTION_MS).toISOString();
      this.db.prepare(`DELETE FROM samples WHERE ts < ?`).run(cutoff);
      this.enforceSize();
      const day = now.toISOString().slice(0, 10);
      if (force || this.lastCheckpointDay !== day) {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        this.lastCheckpointDay = day;
      }
      this.db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
      this.restrictDbFiles();
    } catch (error) {
      logError(`Longevity maintenance skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Closing must never throw into shutdown.
    }
    this.db = undefined;
    this.opened = false;
  }

  private maybeMaintain(): void {
    const now = this.now();
    const overWatermark = this.combinedBytes() > SIZE_WATERMARK_BYTES;
    if (this.restWindow(now) && !overWatermark) {
      return;
    }
    this.maintain(overWatermark);
  }

  private enforceSize(): void {
    if (!this.db || !this.path) {
      return;
    }
    if (this.combinedBytes() <= SIZE_WATERMARK_BYTES) {
      return;
    }
    while (this.combinedBytes() > SIZE_TARGET_BYTES) {
      const deleted = this.db.prepare(`DELETE FROM samples WHERE id IN (SELECT id FROM samples ORDER BY id ASC LIMIT 500)`).run();
      if (Number(deleted.changes ?? 0) === 0) {
        break;
      }
      this.reclaimSpace();
      this.restrictDbFiles();
    }
  }

  private reclaimSpace(): void {
    if (!this.db) {
      return;
    }
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    for (let step = 0; step < 64; step += 1) {
      this.db.exec(`PRAGMA incremental_vacuum(${SIZE_PRUNE_VACUUM_PAGES});`);
      const freelist = this.db.prepare(`PRAGMA freelist_count`).get() as { freelist_count?: number } | undefined;
      if (Number(freelist?.freelist_count ?? 0) === 0) {
        break;
      }
    }
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  }

  private reserveWrite(): boolean {
    if (!this.path) {
      return true;
    }
    if (this.combinedBytes() < SIZE_HARD_CAP_BYTES) {
      return true;
    }
    this.maintain(true);
    return this.combinedBytes() < SIZE_HARD_CAP_BYTES;
  }

  private writesAllowed(): boolean {
    if (!this.path) {
      return true;
    }
    const dir = dirname(this.path);
    const probe = existsSync("/data") && this.path.startsWith("/data") ? "/data" : dir;
    try {
      const space = this.diskSpace(probe);
      if (space.freeBytes < MIN_FREE_BYTES) {
        return false;
      }
      if (space.totalBytes > 0 && space.freeBytes / space.totalBytes < MIN_FREE_RATIO) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  private open(): void {
    if (this.opened) {
      return;
    }
    this.opened = true;
    const target = this.path ?? ":memory:";
    if (this.path) {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    }
    const previousUmask = process.umask(0o077);
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(target);
    } finally {
      process.umask(previousUmask);
    }
    db.exec("PRAGMA auto_vacuum=INCREMENTAL;");
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec(`PRAGMA journal_size_limit=${JOURNAL_SIZE_LIMIT_BYTES};`);
    db.exec("PRAGMA synchronous=NORMAL;");
    db.exec("PRAGMA temp_store=MEMORY;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS samples (
        id INTEGER PRIMARY KEY,
        vin_hash TEXT NOT NULL,
        ts TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS samples_vin_ts ON samples (vin_hash, ts);
    `);
    this.db = db;
    this.restrictDbFiles();
  }

  private restrictDbFiles(): void {
    if (!this.path) {
      return;
    }
    for (const file of [this.path, `${this.path}-wal`, `${this.path}-shm`]) {
      try {
        chmodSync(file, 0o600);
      } catch {
        // WAL/SHM appear after the first write.
      }
    }
  }

  private hashVin(vin: string): string {
    return createHmac("sha256", this.requireHashKey()).update(vin.trim().toUpperCase()).digest("hex");
  }

  private requireHashKey(): Buffer {
    if (!this.hashKey) {
      this.hashKey = loadOrCreateHashKey(this.keyPath);
    }
    return this.hashKey;
  }
}

export function longevityStoreFor(runtime: Runtime): LongevityStore | undefined {
  if (!runtime.config.longevityEnabled) {
    return undefined;
  }
  const existing = stores.get(runtime);
  if (existing) {
    return existing;
  }
  const created = new LongevityStore(
    runtime.config.longevityFile,
    () => runtime.now(),
    undefined,
    undefined,
    runtime.config.tokensFile ? join(dirname(runtime.config.tokensFile), "call-friction.key") : undefined,
  );
  stores.set(runtime, created);
  return created;
}

export function closeLongevityStore(runtime: Runtime): void {
  stores.get(runtime)?.close();
  stores.delete(runtime);
}

function readDiskSpace(dir: string): DiskSpace {
  const stats = statfsSync(dir);
  return {
    freeBytes: Number(stats.bavail) * Number(stats.bsize),
    totalBytes: Number(stats.blocks) * Number(stats.bsize),
  };
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
