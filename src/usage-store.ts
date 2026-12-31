import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./atomic-json.js";
import type { BilledCallKind } from "./billed-calls.js";
import { CoalescedWriter } from "./coalesced-writer.js";
import { AppError } from "./types.js";
import { withUsageLock } from "./usage-lock.js";

export interface UsageCounts {
  live_vehicle_data: number;
  command: number;
  wake: number;
  total: number;
}

export interface UsageSnapshot {
  day: string;
  month: string;
  day_counts: UsageCounts;
  month_counts: UsageCounts;
  live_reads_today: number;
  live_read_daily_cap: number;
}

interface UsageFileShape {
  schema?: number;
  days?: Record<string, UsageCounts>;
  months?: Record<string, UsageCounts>;
  live_reads?: Record<string, number>;
  client_live_reads?: Record<string, Record<string, number>>;
  live_read_fail_closed_day?: string;
}

interface PendingRelease {
  day: string;
  clientId?: string;
}

type ReloadKind = "missing" | "valid" | "migrated" | "recovered" | "corrupt";

const USAGE_SCHEMA = 1;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY = /^\d{4}-\d{2}$/;
const COUNT_KEYS = ["live_vehicle_data", "command", "wake", "total"] as const;
const LEGACY_KEYS = ["days", "months", "live_reads", "client_live_reads"] as const;
const MARKED_KEYS = ["schema", "days", "months", "live_reads", "client_live_reads", "live_read_fail_closed_day"] as const;

const EMPTY_COUNTS: UsageCounts = {
  live_vehicle_data: 0,
  command: 0,
  wake: 0,
  total: 0,
};

export class UsageStore {
  private loaded = false;
  private liveReadChain: Promise<void> = Promise.resolve();
  private readonly writer = new CoalescedWriter("Usage", () => this.persistLocked());
  private days = new Map<string, UsageCounts>();
  private months = new Map<string, UsageCounts>();
  private liveReads = new Map<string, number>();
  private clientLiveReads = new Map<string, Map<string, number>>();
  private persistedDays = new Map<string, UsageCounts>();
  private persistedMonths = new Map<string, UsageCounts>();
  private persistedLiveReads = new Map<string, number>();
  private persistedClientLiveReads = new Map<string, Map<string, number>>();
  private failClosedDay: string | undefined;
  private pendingReleases: PendingRelease[] = [];
  private lastReload: ReloadKind = "missing";

  constructor(
    private readonly path: string | undefined,
    private readonly liveReadDailyCap: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async load(): Promise<void> {
    if (this.loaded && !this.path) {
      return;
    }
    await this.reloadFromDisk();
    this.markPersisted();
    this.loaded = true;
  }

  async recordBilled(kind: BilledCallKind): Promise<void> {
    return this.enqueue(() => this.withExclusive(() => this.recordBilledOnce(kind), { failClosed: false }));
  }

  private async recordBilledOnce(kind: BilledCallKind): Promise<void> {
    const { day, month } = this.periodKeys();
    this.days.set(day, addCount(this.days.get(day), kind));
    this.months.set(month, addCount(this.months.get(month), kind));
    this.pruneHistory(day, month);
  }

  async tryReserveLiveRead(clientId?: string, clientCap?: number): Promise<boolean> {
    return this.enqueue(() => this.withExclusive(() => this.reserveLiveReadOnce(clientId, clientCap)));
  }

  private async reserveLiveReadOnce(clientId?: string, clientCap?: number): Promise<boolean> {
    const day = this.periodKeys().day;
    if (this.failClosedDay === day) {
      return false;
    }
    const current = this.liveReads.get(day) ?? 0;
    if (current >= this.liveReadDailyCap) {
      return false;
    }
    const effectiveClientCap = tighteningCap(this.liveReadDailyCap, clientCap);
    if (clientId && effectiveClientCap !== undefined) {
      const clientCount = this.clientLiveReads.get(day)?.get(clientId) ?? 0;
      if (clientCount >= effectiveClientCap) {
        return false;
      }
    }
    this.liveReads.set(day, current + 1);
    if (clientId) {
      const dayMap = this.clientLiveReads.get(day) ?? new Map<string, number>();
      dayMap.set(clientId, (dayMap.get(clientId) ?? 0) + 1);
      this.clientLiveReads.set(day, dayMap);
    }
    this.pruneHistory(day, this.periodKeys().month);
    return true;
  }

  async releaseLiveRead(clientId?: string): Promise<void> {
    const day = this.periodKeys().day;
    try {
      await this.enqueue(() => this.withExclusive(() => this.releaseLiveReadOnce(day, clientId)));
    } catch {
      this.pendingReleases.push({ day, clientId });
      this.writer.schedule();
    }
  }

  private async releaseLiveReadOnce(day: string, clientId?: string): Promise<void> {
    const current = this.liveReads.get(day) ?? 0;
    if (current <= 0) {
      return;
    }
    this.liveReads.set(day, current - 1);
    if (clientId) {
      const dayMap = this.clientLiveReads.get(day);
      const clientCount = dayMap?.get(clientId) ?? 0;
      if (dayMap && clientCount > 0) {
        dayMap.set(clientId, clientCount - 1);
      }
    }
  }

  async liveReadsToday(): Promise<number> {
    return this.enqueue(() =>
      this.withExclusive(async () => {
        const day = this.periodKeys().day;
        if (this.failClosedDay === day) {
          return this.liveReadDailyCap;
        }
        return this.liveReads.get(day) ?? 0;
      }, { persist: false }),
    );
  }

  async canMakeLiveRead(clientId?: string, clientCap?: number): Promise<boolean> {
    return this.enqueue(() =>
      this.withExclusive(
        async () => {
          const day = this.periodKeys().day;
          if (this.failClosedDay === day) {
            return false;
          }
          if ((this.liveReads.get(day) ?? 0) >= this.liveReadDailyCap) {
            return false;
          }
          const effectiveClientCap = tighteningCap(this.liveReadDailyCap, clientCap);
          if (clientId && effectiveClientCap !== undefined) {
            return (this.clientLiveReads.get(day)?.get(clientId) ?? 0) < effectiveClientCap;
          }
          return true;
        },
        { persist: false },
      ),
    );
  }

  async assertLiveReadAllowed(clientId?: string, clientCap?: number): Promise<void> {
    if (!(await this.canMakeLiveRead(clientId, clientCap))) {
      throw new AppError(
        "live_read_cap",
        `Daily on-demand live vehicle_data cap of ${this.liveReadDailyCap} has been reached.`,
        { live_read_daily_cap: this.liveReadDailyCap, live_reads_today: await this.liveReadsToday() },
      );
    }
  }

  async snapshot(): Promise<UsageSnapshot> {
    return this.enqueue(() =>
      this.withExclusive(
        async () => {
          const { day, month } = this.periodKeys();
          return {
            day,
            month,
            day_counts: this.days.get(day) ?? { ...EMPTY_COUNTS },
            month_counts: this.months.get(month) ?? { ...EMPTY_COUNTS },
            live_reads_today: this.failClosedDay === day ? this.liveReadDailyCap : (this.liveReads.get(day) ?? 0),
            live_read_daily_cap: this.liveReadDailyCap,
          };
        },
        { persist: false, failClosed: false },
      ),
    );
  }

  async flush(): Promise<void> {
    await this.liveReadChain;
    await this.writer.flush();
    if (!this.path) {
      return;
    }
    try {
      await withUsageLock(this.path, async () => {
        await this.mergeFromDiskAndWrite();
      });
    } catch (error) {
      throw usageLockError(error);
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.liveReadChain.then(fn);
    this.liveReadChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async withExclusive<T>(
    fn: () => Promise<T>,
    options: { persist?: boolean; failClosed?: boolean } = {},
  ): Promise<T> {
    const persist = options.persist !== false;
    const failClosed = options.failClosed !== false;
    if (!this.path) {
      await this.reloadFromDisk();
      this.loaded = true;
      return fn();
    }
    let locked = false;
    try {
      return await withUsageLock(this.path, async () => {
        locked = true;
        await this.reloadAndApplyLocalDelta();
        this.loaded = true;
        await this.applyPendingReleases();
        const result = await fn();
        if (persist) {
          try {
            await this.writeAtomic();
            this.markPersisted();
          } catch {
            this.writer.schedule();
          }
        }
        return result;
      });
    } catch (error) {
      if (locked) {
        throw error;
      }
      if (failClosed) {
        throw usageLockError(error);
      }
      await this.reloadFromDisk();
      this.loaded = true;
      const result = await fn();
      if (persist) {
        this.writer.schedule();
      }
      return result;
    }
  }

  private async persistLocked(): Promise<void> {
    if (!this.path) {
      await this.writeAtomic();
      return;
    }
    await withUsageLock(this.path, async () => {
      await this.mergeFromDiskAndWrite();
    });
  }

  private async mergeFromDiskAndWrite(): Promise<void> {
    await this.reloadAndApplyLocalDelta();
    this.loaded = true;
    await this.applyPendingReleases();
    await this.writeAtomic();
    this.markPersisted();
  }

  private async reloadAndApplyLocalDelta(): Promise<void> {
    const memoryDays = cloneCountsMap(this.days);
    const memoryMonths = cloneCountsMap(this.months);
    const memoryLiveReads = new Map(this.liveReads);
    const memoryClientLiveReads = cloneNestedNumberMap(this.clientLiveReads);
    const previousDays = cloneCountsMap(this.persistedDays);
    const previousMonths = cloneCountsMap(this.persistedMonths);
    const previousLiveReads = new Map(this.persistedLiveReads);
    const previousClientLiveReads = cloneNestedNumberMap(this.persistedClientLiveReads);
    await this.reloadFromDisk();
    if (this.lastReload === "migrated" || this.lastReload === "recovered" || this.lastReload === "corrupt") {
      this.days = maxCountsMap(this.days, memoryDays);
      this.months = maxCountsMap(this.months, memoryMonths);
      this.liveReads = maxNumberMap(this.liveReads, memoryLiveReads);
      this.clientLiveReads = maxNestedNumberMap(this.clientLiveReads, memoryClientLiveReads);
      this.markPersisted();
      return;
    }
    this.persistedDays = cloneCountsMap(this.days);
    this.persistedMonths = cloneCountsMap(this.months);
    this.persistedLiveReads = new Map(this.liveReads);
    this.persistedClientLiveReads = cloneNestedNumberMap(this.clientLiveReads);
    this.days = applyCountsDelta(this.days, memoryDays, previousDays);
    this.months = applyCountsDelta(this.months, memoryMonths, previousMonths);
    this.liveReads = applyNumberDelta(this.liveReads, memoryLiveReads, previousLiveReads);
    this.clientLiveReads = applyNestedDelta(this.clientLiveReads, memoryClientLiveReads, previousClientLiveReads);
  }

  private async applyPendingReleases(): Promise<void> {
    const pending = this.pendingReleases;
    this.pendingReleases = [];
    for (const release of pending) {
      await this.releaseLiveReadOnce(release.day, release.clientId);
    }
  }

  private async reloadFromDisk(): Promise<void> {
    if (!this.path) {
      this.lastReload = "missing";
      return;
    }
    const day = this.periodKeys().day;
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (!this.loaded) {
          this.resetCounts();
        }
        this.clearFailClosedIfRolled(day);
        this.lastReload = "missing";
        return;
      }
      this.failClosedDay = day;
      this.lastReload = "corrupt";
      return;
    }
    const parsed = parseUsageFile(raw);
    if (parsed.ok) {
      this.applyParsed(parsed.value);
      this.clearFailClosedIfRolled(day);
      if (parsed.value.live_read_fail_closed_day === day) {
        this.failClosedDay = day;
      }
      this.lastReload = parsed.migrated ? "migrated" : "valid";
      return;
    }
    const salvaged = salvageUsageFile(raw);
    if (salvaged) {
      this.applyParsed(salvaged.value);
      this.clearFailClosedIfRolled(day);
      if (salvaged.value.live_read_fail_closed_day === day) {
        this.failClosedDay = day;
      } else if (salvaged.blocked) {
        this.failClosedDay = day;
      }
      this.lastReload = "recovered";
      return;
    }
    if (!this.loaded) {
      this.resetCounts();
    }
    this.failClosedDay = day;
    this.lastReload = "corrupt";
  }

  private applyParsed(value: UsageFileShape): void {
    this.days = countsMap(value.days);
    this.months = countsMap(value.months);
    this.liveReads = numberMap(value.live_reads);
    this.clientLiveReads = nestedNumberMap(value.client_live_reads);
    this.failClosedDay = typeof value.live_read_fail_closed_day === "string" ? value.live_read_fail_closed_day : undefined;
  }

  private resetCounts(): void {
    this.days = new Map();
    this.months = new Map();
    this.liveReads = new Map();
    this.clientLiveReads = new Map();
  }

  private clearFailClosedIfRolled(day: string): void {
    if (this.failClosedDay && this.failClosedDay !== day) {
      this.failClosedDay = undefined;
    }
  }

  private markPersisted(): void {
    this.persistedDays = cloneCountsMap(this.days);
    this.persistedMonths = cloneCountsMap(this.months);
    this.persistedLiveReads = new Map(this.liveReads);
    this.persistedClientLiveReads = cloneNestedNumberMap(this.clientLiveReads);
  }

  private periodKeys(): { day: string; month: string } {
    const iso = this.now().toISOString();
    return { day: iso.slice(0, 10), month: iso.slice(0, 7) };
  }

  private async writeAtomic(): Promise<void> {
    if (!this.path) {
      return;
    }
    const payload: UsageFileShape = {
      schema: USAGE_SCHEMA,
      days: Object.fromEntries(this.days),
      months: Object.fromEntries(this.months),
      live_reads: Object.fromEntries(this.liveReads),
      client_live_reads: Object.fromEntries(
        [...this.clientLiveReads.entries()].map(([day, counts]) => [day, Object.fromEntries(counts)]),
      ),
    };
    if (this.failClosedDay) {
      payload.live_read_fail_closed_day = this.failClosedDay;
    }
    await writeFileAtomic(this.path, `${JSON.stringify(payload, null, 2)}\n`);
  }

  private pruneHistory(day: string, month: string): void {
    pruneOlderThan(this.days, day, 40);
    pruneOlderThan(this.liveReads, day, 40);
    pruneOlderThan(this.clientLiveReads, day, 40);
    pruneOlderThan(this.months, month, 14);
  }
}

export function tighteningCap(globalCap: number, clientCap: number | undefined): number | undefined {
  if (clientCap === undefined) {
    return undefined;
  }
  return Math.min(globalCap, clientCap);
}

function parseUsageFile(raw: string): { ok: true; value: UsageFileShape; migrated: boolean } | { ok: false } {
  try {
    const value = JSON.parse(raw) as unknown;
    if (isMarkedUsageFile(value)) {
      return { ok: true, value, migrated: false };
    }
    if (isLegacy44UsageFile(value)) {
      return { ok: true, value, migrated: true };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function isMarkedUsageFile(value: unknown): value is UsageFileShape {
  if (!isPlainObject(value) || value.schema !== USAGE_SCHEMA) {
    return false;
  }
  if (!hasOnlyKeys(value, MARKED_KEYS)) {
    return false;
  }
  return isCompleteUsageMaps(value, true);
}

function isLegacy44UsageFile(value: unknown): value is UsageFileShape {
  if (!isPlainObject(value) || "schema" in value) {
    return false;
  }
  if (!hasExactKeys(value, LEGACY_KEYS)) {
    return false;
  }
  return isCompleteUsageMaps(value, false);
}

function isCompleteUsageMaps(value: Record<string, unknown>, marked: boolean): boolean {
  if (!isCountsRecord(value.days, DAY_KEY) || !isCountsRecord(value.months, MONTH_KEY)) {
    return false;
  }
  if (!isDayCountRecord(value.live_reads) || !isClientLiveReads(value.client_live_reads)) {
    return false;
  }
  if (value.live_read_fail_closed_day !== undefined) {
    if (!marked || typeof value.live_read_fail_closed_day !== "string" || !DAY_KEY.test(value.live_read_fail_closed_day)) {
      return false;
    }
  }
  return true;
}

function salvageUsageFile(raw: string): { value: UsageFileShape; blocked: boolean } | undefined {
  const liveReads = extractJsonValue(raw, "live_reads");
  if (!liveReads.found || !isDayCountRecord(liveReads.value)) {
    return undefined;
  }
  const clientLiveReads = extractJsonValue(raw, "client_live_reads");
  if (!clientLiveReads.found || !isClientLiveReads(clientLiveReads.value)) {
    return { value: { live_reads: liveReads.value }, blocked: true };
  }
  const days = extractJsonValue(raw, "days");
  const months = extractJsonValue(raw, "months");
  const failClosed = extractJsonValue(raw, "live_read_fail_closed_day");
  if (failClosed.found && (typeof failClosed.value !== "string" || !DAY_KEY.test(failClosed.value))) {
    return { value: { live_reads: liveReads.value, client_live_reads: clientLiveReads.value }, blocked: true };
  }
  if (days.found && !isCountsRecord(days.value, DAY_KEY)) {
    return {
      value: {
        live_reads: liveReads.value,
        client_live_reads: clientLiveReads.value,
        live_read_fail_closed_day: typeof failClosed.value === "string" ? failClosed.value : undefined,
      },
      blocked: true,
    };
  }
  if (months.found && !isCountsRecord(months.value, MONTH_KEY)) {
    return {
      value: {
        days: days.found ? (days.value as Record<string, UsageCounts>) : undefined,
        live_reads: liveReads.value,
        client_live_reads: clientLiveReads.value,
        live_read_fail_closed_day: typeof failClosed.value === "string" ? failClosed.value : undefined,
      },
      blocked: true,
    };
  }
  return {
    value: {
      days: days.found ? (days.value as Record<string, UsageCounts>) : undefined,
      months: months.found ? (months.value as Record<string, UsageCounts>) : undefined,
      live_reads: liveReads.value,
      client_live_reads: clientLiveReads.value,
      live_read_fail_closed_day: typeof failClosed.value === "string" ? failClosed.value : undefined,
    },
    blocked: false,
  };
}

function extractJsonValue(raw: string, field: string): { found: boolean; value?: unknown } {
  const key = `"${field}"`;
  const keyIndex = raw.indexOf(key);
  if (keyIndex < 0) {
    return { found: false };
  }
  const colon = raw.indexOf(":", keyIndex + key.length);
  if (colon < 0) {
    return { found: true };
  }
  let index = colon + 1;
  while (index < raw.length && /\s/.test(raw[index] ?? "")) {
    index += 1;
  }
  const start = raw[index];
  if (start === "{" || start === "[") {
    const end = matchingBracket(raw, index);
    if (end < 0) {
      return { found: true };
    }
    try {
      return { found: true, value: JSON.parse(raw.slice(index, end + 1)) as unknown };
    } catch {
      return { found: true };
    }
  }
  if (start === '"') {
    const end = closingQuote(raw, index);
    if (end < 0) {
      return { found: true };
    }
    try {
      return { found: true, value: JSON.parse(raw.slice(index, end + 1)) as unknown };
    } catch {
      return { found: true };
    }
  }
  const match = raw.slice(index).match(/^-?\d+(?:\.\d+)?|true|false|null/);
  if (!match) {
    return { found: true };
  }
  try {
    return { found: true, value: JSON.parse(match[0]) as unknown };
  } catch {
    return { found: true };
  }
}

function matchingBracket(raw: string, start: number): number {
  const open = raw[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === open) {
      depth += 1;
    } else if (char === close) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function closingQuote(raw: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < raw.length; index += 1) {
    const char = raw[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      return index;
    }
  }
  return -1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isCountsRecord(value: unknown, keyPattern: RegExp): value is Record<string, UsageCounts> {
  if (!isPlainObject(value)) {
    return false;
  }
  return Object.entries(value).every(([key, counts]) => keyPattern.test(key) && isUsageCounts(counts));
}

function isUsageCounts(value: unknown): value is UsageCounts {
  if (!isPlainObject(value) || !hasExactKeys(value, COUNT_KEYS)) {
    return false;
  }
  return COUNT_KEYS.every((key) => isNonNegativeInteger(value[key]));
}

function isDayCountRecord(value: unknown): value is Record<string, number> {
  if (!isPlainObject(value)) {
    return false;
  }
  return Object.entries(value).every(([key, count]) => DAY_KEY.test(key) && isNonNegativeInteger(count));
}

function isClientLiveReads(value: unknown): value is Record<string, Record<string, number>> {
  if (!isPlainObject(value)) {
    return false;
  }
  return Object.entries(value).every(([day, counts]) => DAY_KEY.test(day) && isClientCountRecord(counts));
}

function isClientCountRecord(value: unknown): value is Record<string, number> {
  if (!isPlainObject(value)) {
    return false;
  }
  return Object.values(value).every((count) => isNonNegativeInteger(count));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function pruneOlderThan<T>(map: Map<string, T>, current: string, keep: number): void {
  if (map.size <= keep) {
    return;
  }
  const keys = [...map.keys()].sort();
  for (const key of keys) {
    if (map.size <= keep) {
      return;
    }
    if (key !== current) {
      map.delete(key);
    }
  }
}

function addCount(current: UsageCounts | undefined, kind: BilledCallKind): UsageCounts {
  const next = { ...(current ?? EMPTY_COUNTS) };
  next[kind] += 1;
  next.total += 1;
  return next;
}

function countsMap(input: Record<string, UsageCounts> | undefined): Map<string, UsageCounts> {
  const output = new Map<string, UsageCounts>();
  if (!input) {
    return output;
  }
  for (const [key, value] of Object.entries(input)) {
    output.set(key, { ...value });
  }
  return output;
}

function numberMap(input: Record<string, number> | undefined): Map<string, number> {
  const output = new Map<string, number>();
  if (!input) {
    return output;
  }
  for (const [key, value] of Object.entries(input)) {
    output.set(key, value);
  }
  return output;
}

function nestedNumberMap(input: Record<string, Record<string, number>> | undefined): Map<string, Map<string, number>> {
  const output = new Map<string, Map<string, number>>();
  if (!input) {
    return output;
  }
  for (const [day, counts] of Object.entries(input)) {
    output.set(day, numberMap(counts));
  }
  return output;
}

function isUsageLockTimeout(error: unknown): boolean {
  return error instanceof Error && (error.message === "usage_lock_timeout" || error.message.includes("usage_lock"));
}

function usageLockError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }
  if (isUsageLockTimeout(error) && error instanceof Error && error.message === "usage_lock_timeout") {
    return new AppError("usage_lock_timeout", "Usage file lock timed out; refusing the live read.");
  }
  return new AppError("usage_lock_failed", "Usage file lock failed; refusing the live read.");
}

function cloneCountsMap(input: Map<string, UsageCounts>): Map<string, UsageCounts> {
  return new Map([...input.entries()].map(([key, value]) => [key, { ...value }]));
}

function cloneNestedNumberMap(input: Map<string, Map<string, number>>): Map<string, Map<string, number>> {
  return new Map([...input.entries()].map(([day, counts]) => [day, new Map(counts)]));
}

function maxCountsMap(disk: Map<string, UsageCounts>, memory: Map<string, UsageCounts>): Map<string, UsageCounts> {
  const merged = cloneCountsMap(disk);
  for (const [key, counts] of memory) {
    const current = merged.get(key) ?? EMPTY_COUNTS;
    merged.set(key, {
      live_vehicle_data: Math.max(current.live_vehicle_data, counts.live_vehicle_data),
      command: Math.max(current.command, counts.command),
      wake: Math.max(current.wake, counts.wake),
      total: Math.max(current.total, counts.total),
    });
  }
  return merged;
}

function maxNumberMap(disk: Map<string, number>, memory: Map<string, number>): Map<string, number> {
  const merged = new Map(disk);
  for (const [key, count] of memory) {
    merged.set(key, Math.max(merged.get(key) ?? 0, count));
  }
  return merged;
}

function maxNestedNumberMap(
  disk: Map<string, Map<string, number>>,
  memory: Map<string, Map<string, number>>,
): Map<string, Map<string, number>> {
  const merged = cloneNestedNumberMap(disk);
  for (const [day, counts] of memory) {
    merged.set(day, maxNumberMap(merged.get(day) ?? new Map(), counts));
  }
  return merged;
}

function applyCountsDelta(
  disk: Map<string, UsageCounts>,
  memory: Map<string, UsageCounts>,
  persisted: Map<string, UsageCounts>,
): Map<string, UsageCounts> {
  const merged = cloneCountsMap(disk);
  const keys = new Set([...memory.keys(), ...persisted.keys()]);
  for (const key of keys) {
    const delta = subtractCounts(memory.get(key), persisted.get(key));
    if (delta.total === 0 && delta.live_vehicle_data === 0 && delta.command === 0 && delta.wake === 0) {
      continue;
    }
    merged.set(key, addCounts(merged.get(key), delta));
  }
  return merged;
}

function applyNumberDelta(
  disk: Map<string, number>,
  memory: Map<string, number>,
  persisted: Map<string, number>,
): Map<string, number> {
  const merged = new Map(disk);
  const keys = new Set([...memory.keys(), ...persisted.keys()]);
  for (const key of keys) {
    const delta = (memory.get(key) ?? 0) - (persisted.get(key) ?? 0);
    if (delta === 0) {
      continue;
    }
    merged.set(key, Math.max(0, (merged.get(key) ?? 0) + delta));
  }
  return merged;
}

function applyNestedDelta(
  disk: Map<string, Map<string, number>>,
  memory: Map<string, Map<string, number>>,
  persisted: Map<string, Map<string, number>>,
): Map<string, Map<string, number>> {
  const merged = cloneNestedNumberMap(disk);
  const days = new Set([...memory.keys(), ...persisted.keys()]);
  for (const day of days) {
    merged.set(day, applyNumberDelta(merged.get(day) ?? new Map(), memory.get(day) ?? new Map(), persisted.get(day) ?? new Map()));
  }
  return merged;
}

function subtractCounts(memory: UsageCounts | undefined, persisted: UsageCounts | undefined): UsageCounts {
  return {
    live_vehicle_data: (memory?.live_vehicle_data ?? 0) - (persisted?.live_vehicle_data ?? 0),
    command: (memory?.command ?? 0) - (persisted?.command ?? 0),
    wake: (memory?.wake ?? 0) - (persisted?.wake ?? 0),
    total: (memory?.total ?? 0) - (persisted?.total ?? 0),
  };
}

function addCounts(current: UsageCounts | undefined, delta: UsageCounts): UsageCounts {
  const base = current ?? EMPTY_COUNTS;
  return {
    live_vehicle_data: Math.max(0, base.live_vehicle_data + delta.live_vehicle_data),
    command: Math.max(0, base.command + delta.command),
    wake: Math.max(0, base.wake + delta.wake),
    total: Math.max(0, base.total + delta.total),
  };
}
