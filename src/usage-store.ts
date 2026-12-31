import { readJsonFile, writeFileAtomic } from "./atomic-json.js";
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
  private readonly writer = new CoalescedWriter("Usage", () => this.writeAtomic());
  private days = new Map<string, UsageCounts>();
  private months = new Map<string, UsageCounts>();
  private liveReads = new Map<string, number>();
  private clientLiveReads = new Map<string, Map<string, number>>();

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
    this.loaded = true;
  }

  async recordBilled(kind: BilledCallKind): Promise<void> {
    return this.enqueue(() => this.withExclusive(() => this.recordBilledOnce(kind)));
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
    return this.enqueue(() => this.withExclusive(() => this.releaseLiveReadOnce(clientId)));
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
      this.withExclusive(async () => this.liveReads.get(this.periodKeys().day) ?? 0, { persist: false }),
    );
  }

  async canMakeLiveRead(clientId?: string, clientCap?: number): Promise<boolean> {
    return this.enqueue(() =>
      this.withExclusive(
        async () => {
          const day = this.periodKeys().day;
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
            live_reads_today: this.liveReads.get(day) ?? 0,
            live_read_daily_cap: this.liveReadDailyCap,
          };
        },
        { persist: false },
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
      if (isUsageLockTimeout(error)) {
        throw usageLockTimeoutError();
      }
      throw error;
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

  private async withExclusive<T>(fn: () => Promise<T>, options: { persist?: boolean } = {}): Promise<T> {
    const persist = options.persist !== false;
    if (!this.path) {
      await this.reloadFromDisk();
      this.loaded = true;
      return fn();
    }
    let locked = false;
    try {
      return await withUsageLock(this.path, async () => {
        locked = true;
        await this.reloadFromDisk();
        this.loaded = true;
        const result = await fn();
        if (persist) {
          try {
            await this.writeAtomic();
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
      if (isUsageLockTimeout(error)) {
        throw usageLockTimeoutError();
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

  private async mergeFromDiskAndWrite(): Promise<void> {
    const memoryDays = cloneCountsMap(this.days);
    const memoryMonths = cloneCountsMap(this.months);
    const memoryLiveReads = new Map(this.liveReads);
    const memoryClientLiveReads = cloneNestedNumberMap(this.clientLiveReads);
    await this.reloadFromDisk();
    this.loaded = true;
    this.days = mergeCountsMaps(this.days, memoryDays);
    this.months = mergeCountsMaps(this.months, memoryMonths);
    this.liveReads = mergeNumberMaps(this.liveReads, memoryLiveReads);
    this.clientLiveReads = mergeNestedNumberMaps(this.clientLiveReads, memoryClientLiveReads);
    await this.writeAtomic();
  }

  private async reloadFromDisk(): Promise<void> {
    if (!this.path) {
      return;
    }
    const parsed = await readJsonFile<UsageFileShape>(this.path);
    if (!parsed.ok) {
      if (!this.loaded) {
        this.days = new Map();
        this.months = new Map();
        this.liveReads = new Map();
        this.clientLiveReads = new Map();
      }
      return;
    }
    this.days = countsMap(parsed.value.days);
    this.months = countsMap(parsed.value.months);
    this.liveReads = numberMap(parsed.value.live_reads);
    this.clientLiveReads = nestedNumberMap(parsed.value.client_live_reads);
  }

  private periodKeys(): { day: string; month: string } {
    const iso = this.now().toISOString();
    return { day: iso.slice(0, 10), month: iso.slice(0, 7) };
  }

  private async writeAtomic(): Promise<void> {
    if (!this.path) {
      return;
    }
    const payload = `${JSON.stringify(
      {
        days: Object.fromEntries(this.days),
        months: Object.fromEntries(this.months),
        live_reads: Object.fromEntries(this.liveReads),
        client_live_reads: Object.fromEntries(
          [...this.clientLiveReads.entries()].map(([day, counts]) => [day, Object.fromEntries(counts)]),
        ),
      },
      null,
      2,
    )}\n`;
    await writeFileAtomic(this.path, payload);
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
  return error instanceof Error && error.message === "usage_lock_timeout";
}

function usageLockTimeoutError(): AppError {
  return new AppError("usage_lock_timeout", "Usage file lock timed out; refusing the live read.");
}

function cloneCountsMap(input: Map<string, UsageCounts>): Map<string, UsageCounts> {
  return new Map([...input.entries()].map(([key, value]) => [key, { ...value }]));
}

function cloneNestedNumberMap(input: Map<string, Map<string, number>>): Map<string, Map<string, number>> {
  return new Map([...input.entries()].map(([day, counts]) => [day, new Map(counts)]));
}

function mergeCountsMaps(
  disk: Map<string, UsageCounts>,
  memory: Map<string, UsageCounts>,
): Map<string, UsageCounts> {
  const merged = cloneCountsMap(disk);
  for (const [key, value] of memory) {
    const current = merged.get(key);
    merged.set(key, {
      live_vehicle_data: Math.max(current?.live_vehicle_data ?? 0, value.live_vehicle_data),
      command: Math.max(current?.command ?? 0, value.command),
      wake: Math.max(current?.wake ?? 0, value.wake),
      total: Math.max(current?.total ?? 0, value.total),
    });
  }
  return merged;
}

function mergeNumberMaps(disk: Map<string, number>, memory: Map<string, number>): Map<string, number> {
  const merged = new Map(disk);
  for (const [key, value] of memory) {
    merged.set(key, Math.max(merged.get(key) ?? 0, value));
  }
  return merged;
}

function mergeNestedNumberMaps(
  disk: Map<string, Map<string, number>>,
  memory: Map<string, Map<string, number>>,
): Map<string, Map<string, number>> {
  const merged = cloneNestedNumberMap(disk);
  for (const [day, counts] of memory) {
    merged.set(day, mergeNumberMaps(merged.get(day) ?? new Map(), counts));
  }
  return merged;
}
