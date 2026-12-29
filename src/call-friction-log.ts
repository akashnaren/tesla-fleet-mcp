import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getClientContext } from "./client-context.js";
import { isAuditAdmin } from "./audit-log.js";
import { logError } from "./logger.js";
import { redactSecrets, redactText } from "./redact.js";

export const CALL_FRICTION_SERVER = "tesla-fleet-mcp";
export const RAW_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const DAILY_ROLLUP_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
export const SIZE_WATERMARK_BYTES = 40 * 1024 * 1024;
export const SIZE_TARGET_BYTES = 35 * 1024 * 1024;
export const SIZE_HARD_CAP_BYTES = 50 * 1024 * 1024;
export const JOURNAL_SIZE_LIMIT_BYTES = 5_242_880;
export const MIN_FREE_BYTES = 500 * 1024 * 1024;
export const MIN_FREE_RATIO = 0.15;
export const INCREMENTAL_VACUUM_PAGES = 32;
export const SIZE_PRUNE_VACUUM_PAGES = 256;
export const HASH_KEY_BYTES = 32;

export type FrictionErrorClass = "schema" | "auth" | "empty" | "timeout" | "quota" | "other";

export interface CallFrictionRow {
  timestamp: string;
  server: string;
  tool: string;
  args_hash: string;
  attempt_index: number;
  error_code: FrictionErrorClass | null;
  empty: boolean;
  duration_ms: number;
  client_id: string;
}

export interface CallFrictionRecordInput {
  tool: string;
  args: unknown;
  durationMs: number;
  result?: unknown;
  error?: unknown;
  clientId?: string;
}

export interface DiskSpace {
  freeBytes: number;
  totalBytes: number;
}

const SCHEMA_CODES = new Set([
  "invalid_json",
  "invalid_vin",
  "invalid_endpoints",
  "invalid_command",
  "vehicle_required",
  "vehicle_ambiguous",
  "vehicle_not_found",
  "payload_too_large",
]);

const AUTH_CODES = new Set([
  "unauthorized",
  "auth_failed",
  "oauth_failed",
  "token_refresh_failed",
  "read_only",
  "command_blocked",
  "sensitive_blocked",
  "vehicle_not_allowed",
  "confirm_required",
  "missing_scope",
]);

const TIMEOUT_CODES = new Set(["timeout", "vehicle_offline", "tesla_unavailable"]);
const QUOTA_CODES = new Set(["live_read_cap", "rate_limited", "quota"]);

export class CallFrictionLog {
  private db: DatabaseSync | undefined;
  private opened = false;
  private lastCheckpointDay = "";
  private hashKey: Buffer | undefined;
  private peakBytes = 0;
  private readonly attempts = new Map<string, number>();

  constructor(
    private readonly path: string | undefined,
    private readonly now: () => Date = () => new Date(),
    private readonly diskSpace: (dir: string) => DiskSpace = readDiskSpace,
    private readonly restWindow: (now: Date) => boolean = isPacificRestWindow,
    private readonly keyPath: string | undefined = undefined,
  ) {}

  record(input: CallFrictionRecordInput): void {
    try {
      this.open();
      if (!this.db) {
        return;
      }
      if (!this.writesAllowed()) {
        return;
      }
      if (!this.reserveWrite()) {
        return;
      }
      const tool = sanitizeId(input.tool);
      const argsHash = hashArgs(input.args, this.requireHashKey());
      const attemptKey = `${tool}:${argsHash}`;
      const failed = isErrorResult(input.result) || input.error !== undefined;
      const attemptIndex = this.attempts.get(attemptKey) ?? 0;
      if (failed) {
        this.attempts.set(attemptKey, attemptIndex + 1);
      } else {
        this.attempts.delete(attemptKey);
      }
      const empty = isEmptyResult(input.result);
      const errorClass = classifyCall(input.result, input.error, empty);
      const client = getClientContext();
      this.db
        .prepare(
          `INSERT INTO calls (ts, server, tool, args_hash, attempt_index, error_code, empty, duration_ms, client_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.now().toISOString(),
          CALL_FRICTION_SERVER,
          tool,
          argsHash,
          attemptIndex,
          errorClass,
          empty ? 1 : 0,
          Math.max(0, Math.round(input.durationMs)),
          sanitizeId(input.clientId ?? client?.id ?? "stdio"),
        );
      this.restrictDbFiles();
      this.notePeak();
      this.maybeMaintain();
      this.notePeak();
    } catch (error) {
      logError(`Call friction log write skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  rememberOdometer(vin: string, miles: number, source: "live" | "cached"): void {
    try {
      if (!Number.isFinite(miles) || miles < 0) {
        return;
      }
      this.open();
      if (!this.db) {
        return;
      }
      if (!this.writesAllowed()) {
        return;
      }
      if (!this.reserveWrite()) {
        return;
      }
      const vinHash = hashVin(vin, this.requireHashKey());
      const recordedAt = this.now().toISOString();
      const existing = this.db
        .prepare(`SELECT miles, recorded_at FROM last_odometer WHERE vin_hash = ?`)
        .get(vinHash) as { miles?: number; recorded_at?: string } | undefined;
      if (
        existing &&
        typeof existing.miles === "number" &&
        Number.isFinite(existing.miles) &&
        typeof existing.recorded_at === "string"
      ) {
        const newer = Date.parse(recordedAt) > Date.parse(existing.recorded_at);
        if (!newer || miles < existing.miles) {
          return;
        }
      }
      this.db
        .prepare(
          `INSERT INTO last_odometer (vin_hash, miles, recorded_at, source)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(vin_hash) DO UPDATE SET
             miles = excluded.miles,
             recorded_at = excluded.recorded_at,
             source = excluded.source`,
        )
        .run(vinHash, miles, recordedAt, source);
      this.restrictDbFiles();
    } catch (error) {
      logError(`Odometer persist skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  lastOdometer(vin: string): { miles: number; recorded_at: string; source: string } | undefined {
    try {
      this.open();
      if (!this.db) {
        return undefined;
      }
      const row = this.db
        .prepare(`SELECT miles, recorded_at, source FROM last_odometer WHERE vin_hash = ?`)
        .get(hashVin(vin, this.requireHashKey())) as { miles?: number; recorded_at?: string; source?: string } | undefined;
      if (!row || typeof row.miles !== "number" || !Number.isFinite(row.miles) || typeof row.recorded_at !== "string") {
        return undefined;
      }
      return { miles: row.miles, recorded_at: row.recorded_at, source: typeof row.source === "string" ? row.source : "live" };
    } catch (error) {
      logError(`Odometer read skipped: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  listForCaller(limit = 50): { entries: CallFrictionRow[]; rollups: unknown[]; scoped: "own" | "all" } {
    try {
      this.open();
      if (!this.db) {
        return { entries: [], rollups: [], scoped: "all" };
      }
      const bounded = Math.min(200, Math.max(1, Math.floor(limit)));
      const client = getClientContext();
      const admin = isAuditAdmin(client);
      const rows = admin
        ? (this.db.prepare(`SELECT ts, server, tool, args_hash, attempt_index, error_code, empty, duration_ms, client_id FROM calls ORDER BY id DESC LIMIT ?`).all(bounded) as unknown as RawRow[])
        : (this.db
            .prepare(
              `SELECT ts, server, tool, args_hash, attempt_index, error_code, empty, duration_ms, client_id FROM calls WHERE client_id = ? ORDER BY id DESC LIMIT ?`,
            )
            .all(sanitizeId(client?.id ?? "stdio"), bounded) as unknown as RawRow[]);
      const rollups = this.db
        .prepare(
          `SELECT period, grain, server, tool, error_code, calls, empty_count, duration_ms_sum FROM rollups ORDER BY period DESC LIMIT ?`,
        )
        .all(bounded);
      return {
        entries: rows.map(fromRaw).reverse(),
        rollups,
        scoped: admin ? "all" : "own",
      };
    } catch (error) {
      logError(`Call friction log read skipped: ${error instanceof Error ? error.message : String(error)}`);
      return { entries: [], rollups: [], scoped: "all" };
    }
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
      this.rollupAndPrune(now);
      this.enforceSize();
      const day = now.toISOString().slice(0, 10);
      if (force || this.lastCheckpointDay !== day) {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        this.lastCheckpointDay = day;
      }
      this.db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
      this.restrictDbFiles();
    } catch (error) {
      logError(`Call friction log maintenance skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  combinedBytes(): number {
    if (!this.path) {
      return 0;
    }
    return fileSize(this.path) + fileSize(`${this.path}-wal`) + fileSize(`${this.path}-shm`);
  }

  peakCombinedBytes(): number {
    this.notePeak();
    return this.peakBytes;
  }

  private notePeak(): void {
    this.peakBytes = Math.max(this.peakBytes, this.combinedBytes());
  }

  rowCount(): number {
    try {
      this.open();
      if (!this.db) {
        return 0;
      }
      const row = this.db.prepare(`SELECT COUNT(*) AS n FROM calls`).get() as { n?: number } | undefined;
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Closing must never throw into shutdown of a tool path.
    }
    this.db = undefined;
    this.opened = false;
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
      CREATE TABLE IF NOT EXISTS calls (
        id INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        error_code TEXT,
        empty INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        client_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rollups (
        period TEXT NOT NULL,
        grain TEXT NOT NULL,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        error_code TEXT NOT NULL,
        calls INTEGER NOT NULL,
        empty_count INTEGER NOT NULL,
        duration_ms_sum INTEGER NOT NULL,
        PRIMARY KEY (period, grain, server, tool, error_code)
      );
      CREATE INDEX IF NOT EXISTS calls_ts ON calls (ts);
      CREATE TABLE IF NOT EXISTS last_odometer (
        vin_hash TEXT PRIMARY KEY,
        miles REAL NOT NULL,
        recorded_at TEXT NOT NULL,
        source TEXT NOT NULL
      );
    `);
    this.db = db;
    this.restrictDbFiles();
    this.requireHashKey();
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

  private requireHashKey(): Buffer {
    if (this.hashKey) {
      return this.hashKey;
    }
    this.hashKey = loadOrCreateHashKey(this.resolveKeyPath());
    return this.hashKey;
  }

  private resolveKeyPath(): string | undefined {
    if (this.keyPath) {
      return this.keyPath;
    }
    return this.path ? join(dirname(this.path), "call-friction.key") : undefined;
  }

  private reserveWrite(): boolean {
    if (!this.path) {
      return true;
    }
    if (this.combinedBytes() <= SIZE_WATERMARK_BYTES) {
      return true;
    }
    this.notePeak();
    this.maintain(true);
    this.notePeak();
    return this.combinedBytes() <= SIZE_WATERMARK_BYTES;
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

  private maybeMaintain(): void {
    const now = this.now();
    const overWatermark = this.combinedBytes() > SIZE_WATERMARK_BYTES;
    if (this.restWindow(now) && !overWatermark) {
      return;
    }
    this.maintain(overWatermark);
  }

  private rollupAndPrune(now: Date): void {
    if (!this.db) {
      return;
    }
    const rawCutoff = new Date(now.getTime() - RAW_RETENTION_MS).toISOString();
    const dailyCutoff = new Date(now.getTime() - DAILY_ROLLUP_RETENTION_MS).toISOString().slice(0, 10);
    this.db.exec("BEGIN;");
    try {
      this.db
        .prepare(
          `INSERT INTO rollups (period, grain, server, tool, error_code, calls, empty_count, duration_ms_sum)
           SELECT substr(ts, 1, 10), 'day', server, tool, COALESCE(error_code, 'ok'), COUNT(*), SUM(empty), SUM(duration_ms)
           FROM calls WHERE ts < ?
           GROUP BY substr(ts, 1, 10), server, tool, COALESCE(error_code, 'ok')
           ON CONFLICT(period, grain, server, tool, error_code) DO UPDATE SET
             calls = calls + excluded.calls,
             empty_count = empty_count + excluded.empty_count,
             duration_ms_sum = duration_ms_sum + excluded.duration_ms_sum`,
        )
        .run(rawCutoff);
      this.db.prepare(`DELETE FROM calls WHERE ts < ?`).run(rawCutoff);
      this.db
        .prepare(
          `INSERT INTO rollups (period, grain, server, tool, error_code, calls, empty_count, duration_ms_sum)
           SELECT strftime('%Y-W%W', period), 'week', server, tool, error_code, SUM(calls), SUM(empty_count), SUM(duration_ms_sum)
           FROM rollups WHERE grain = 'day' AND period < ?
           GROUP BY strftime('%Y-W%W', period), server, tool, error_code
           ON CONFLICT(period, grain, server, tool, error_code) DO UPDATE SET
             calls = calls + excluded.calls,
             empty_count = empty_count + excluded.empty_count,
             duration_ms_sum = duration_ms_sum + excluded.duration_ms_sum`,
        )
        .run(dailyCutoff);
      this.db.prepare(`DELETE FROM rollups WHERE grain = 'day' AND period < ?`).run(dailyCutoff);
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  private enforceSize(): void {
    if (!this.db || !this.path) {
      return;
    }
    if (this.combinedBytes() <= SIZE_WATERMARK_BYTES) {
      return;
    }
    while (this.combinedBytes() > SIZE_TARGET_BYTES) {
      const before = this.combinedBytes();
      const deleted = this.db.prepare(`DELETE FROM calls WHERE id IN (SELECT id FROM calls ORDER BY id ASC LIMIT 500)`).run();
      if (Number(deleted.changes ?? 0) === 0) {
        const rolled = this.db.prepare(`DELETE FROM rollups WHERE rowid IN (SELECT rowid FROM rollups ORDER BY period ASC LIMIT 100)`).run();
        if (Number(rolled.changes ?? 0) === 0) {
          break;
        }
      }
      this.reclaimSpace();
      this.restrictDbFiles();
      if (this.combinedBytes() >= before && Number(deleted.changes ?? 0) === 0) {
        break;
      }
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
}

interface RawRow {
  ts: string;
  server: string;
  tool: string;
  args_hash: string;
  attempt_index: number;
  error_code: string | null;
  empty: number;
  duration_ms: number;
  client_id: string;
}

export function hashArgs(args: unknown, key: Buffer | string): string {
  const redacted = redactSecrets(stripSecretHeaders(args ?? {}));
  return createHmac("sha256", key).update(stableStringify(redacted)).digest("hex");
}

function hashVin(vin: string, key: Buffer): string {
  return createHmac("sha256", key).update(vin.trim().toUpperCase()).digest("hex");
}

export function loadOrCreateHashKey(keyPath: string | undefined): Buffer {
  if (!keyPath) {
    return randomBytes(HASH_KEY_BYTES);
  }
  try {
    const existing = readFileSync(keyPath);
    if (existing.length >= HASH_KEY_BYTES) {
      chmodSync(keyPath, 0o600);
      return existing;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const created = randomBytes(HASH_KEY_BYTES);
  writeFileSync(keyPath, created, { mode: 0o600 });
  chmodSync(keyPath, 0o600);
  return created;
}

export function classifyCall(result: unknown, error: unknown, empty: boolean): FrictionErrorClass | null {
  const code = errorCodeOf(result, error);
  if (!code && !isErrorResult(result) && error === undefined) {
    return empty ? "empty" : null;
  }
  return classifyErrorCode(code);
}

export function classifyErrorCode(code: string | null): FrictionErrorClass {
  if (!code) {
    return "other";
  }
  const normalized = code.trim().toLowerCase();
  if (SCHEMA_CODES.has(normalized) || normalized.startsWith("invalid_")) {
    return "schema";
  }
  if (AUTH_CODES.has(normalized) || normalized.includes("auth") || normalized.includes("token") || normalized.includes("oauth")) {
    return "auth";
  }
  if (TIMEOUT_CODES.has(normalized) || normalized.includes("timeout")) {
    return "timeout";
  }
  if (QUOTA_CODES.has(normalized) || normalized.includes("quota") || normalized.includes("rate_limit")) {
    return "quota";
  }
  if (normalized === "empty") {
    return "empty";
  }
  return "other";
}

export function isPacificRestWindow(now: Date): boolean {
  const hour = Number.parseInt(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      hourCycle: "h23",
    }).format(now),
    10,
  );
  return hour >= 20 || hour < 7;
}

function fromRaw(row: RawRow): CallFrictionRow {
  return {
    timestamp: row.ts,
    server: row.server,
    tool: row.tool,
    args_hash: row.args_hash,
    attempt_index: row.attempt_index,
    error_code: (row.error_code as FrictionErrorClass | null) ?? null,
    empty: row.empty === 1,
    duration_ms: row.duration_ms,
    client_id: row.client_id,
  };
}

function isErrorResult(result: unknown): boolean {
  return Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError === true);
}

function errorCodeOf(result: unknown, error: unknown): string | null {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  if (result && typeof result === "object") {
    const structured = (result as { structuredContent?: { code?: unknown } }).structuredContent;
    if (structured && typeof structured.code === "string") {
      return structured.code;
    }
  }
  return isErrorResult(result) ? "other" : null;
}

function isEmptyResult(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (Array.isArray(structured) && structured.length === 0) {
    return true;
  }
  if (structured && typeof structured === "object") {
    const record = structured as Record<string, unknown>;
    if (Array.isArray(record.value) && record.value.length === 0) {
      return true;
    }
    if (Array.isArray(record.vehicles) && record.vehicles.length === 0) {
      return true;
    }
    if (Array.isArray(record.snapshots) && record.snapshots.length === 0) {
      return true;
    }
    if (record.snapshot === null) {
      return true;
    }
  }
  const content = (result as { content?: Array<{ text?: string }> }).content;
  const text = content?.[0]?.text;
  if (!text) {
    return false;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.length === 0;
    }
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      return record.snapshot === null || (Array.isArray(record.snapshots) && record.snapshots.length === 0);
    }
  } catch {
    return false;
  }
  return false;
}

function stripSecretHeaders(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretHeaders(item));
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (/authorization|cookie|token|secret|password/i.test(key)) {
        continue;
      }
      output[key] = stripSecretHeaders(nested);
    }
    return output;
  }
  return value;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, nested]) => `${JSON.stringify(key)}:${stableStringify(nested)}`).join(",")}}`;
}

function sanitizeId(value: string): string {
  return redactText(value).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 64) || "unknown";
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
