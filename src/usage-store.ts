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
  days?: Record<string, Partial<UsageCounts>>;
  months?: Record<string, Partial<UsageCounts>>;
  live_reads?: Record<string, number>;
  client_live_reads?: Record<string, Record<string, number>>;
  live_read_fail_closed_day?: string;
}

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
  private pendingReleases: Array<string | undefined> = [];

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
    try {
      await this.enqueue(() => this.withExclusive(() => this.releaseLiveReadOnce(clientId)));
    } catch {
      this.pendingReleases.push(clientId);
      this.writer.schedule();
    }
  }

  private async releaseLiveReadOnce(clientId?: string): Promise<void> {
    const day = this.periodKeys().day;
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
    for (const clientId of pending) {
      await this.releaseLiveReadOnce(clientId);
    }
  }

  private async reloadFromDisk(): Promise<void> {
    if (!this.path) {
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
        return;
      }
      this.failClosedDay = day;
      return;
    }
    const parsed = parseUsageFile(raw);
    if (parsed.ok) {
      this.applyParsed(parsed.value);
      this.clearFailClosedIfRolled(day);
      if (parsed.value.live_read_fail_closed_day === day) {
        this.failClosedDay = day;
      }
      return;
    }
    const salvaged = salvageLiveReads(raw);
    if (salvaged) {
      this.resetCounts();
      this.liveReads = salvaged.liveReads;
      this.clientLiveReads = salvaged.clientLiveReads;
      this.failClosedDay = undefined;
      return;
    }
    if (!this.loaded) {
      this.resetCounts();
    }
    this.failClosedDay = day;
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

function parseUsageFile(raw: string): { ok: true; value: UsageFileShape } | { ok: false } {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isUsageFileShape(value)) {
      return { ok: false };
    }
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function isUsageFileShape(value: unknown): value is UsageFileShape {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.live_reads !== undefined && !isNumberRecord(record.live_reads)) {
    return false;
  }
  if (record.client_live_reads !== undefined && !isNestedNumberRecord(record.client_live_reads)) {
    return false;
  }
  if (record.days !== undefined && !isCountsRecord(record.days)) {
    return false;
  }
  if (record.months !== undefined && !isCountsRecord(record.months)) {
    return false;
  }
  if (
    record.live_read_fail_closed_day !== undefined &&
    typeof record.live_read_fail_closed_day !== "string"
  ) {
    return false;
  }
  return true;
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((item) => typeof item === "number" && Number.isFinite(item));
}

function isNestedNumberRecord(value: unknown): value is Record<string, Record<string, number>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((item) => isNumberRecord(item));
}

function isCountsRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((item) => item !== null && typeof item === "object" && !Array.isArray(item));
}

function salvageLiveReads(raw: string):
  | { liveReads: Map<string, number>; clientLiveReads: Map<string, Map<string, number>> }
  | undefined {
  const liveReads = salvageNumberMap(raw, "live_reads");
  if (!liveReads) {
    return undefined;
  }
  return {
    liveReads,
    clientLiveReads: salvageNestedNumberMap(raw, "client_live_reads") ?? new Map(),
  };
}

function salvageNumberMap(raw: string, field: string): Map<string, number> | undefined {
  const match = raw.match(new RegExp(`"${field}"\\s*:\\s*\\{([^}]*)\\}`));
  if (!match?.[1]) {
    return undefined;
  }
  const output = new Map<string, number>();
  const entry = /"(\d{4}-\d{2}-\d{2})"\s*:\s*(-?\d+(?:\.\d+)?)/g;
  let found = false;
  for (const item of match[1].matchAll(entry)) {
    const day = item[1];
    const count = Number(item[2]);
    if (!day || !Number.isFinite(count)) {
      continue;
    }
    output.set(day, Math.max(0, Math.floor(count)));
    found = true;
  }
  return found ? output : undefined;
}

function salvageNestedNumberMap(raw: string, field: string): Map<string, Map<string, number>> | undefined {
  const match = raw.match(new RegExp(`"${field}"\\s*:\\s*\\{([\\s\\S]*)\\}\\s*(,|\\})`));
  if (!match?.[1]) {
    return undefined;
  }
  return undefined;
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

function countsMap(input: Record<string, Partial<UsageCounts>> | undefined): Map<string, UsageCounts> {
  const output = new Map<string, UsageCounts>();
  if (!input) {
    return output;
  }
  for (const [key, value] of Object.entries(input)) {
    output.set(key, {
      live_vehicle_data: numberOrZero(value.live_vehicle_data),
      command: numberOrZero(value.command),
      wake: numberOrZero(value.wake),
      total: numberOrZero(value.total),
    });
  }
  return output;
}

function numberMap(input: Record<string, number> | undefined): Map<string, number> {
  const output = new Map<string, number>();
  if (!input) {
    return output;
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      output.set(key, value);
    }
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

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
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
