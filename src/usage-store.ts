import { readJsonFile, writeFileAtomic } from "./atomic-json.js";
import type { BilledCallKind } from "./billed-calls.js";
import { AppError } from "./types.js";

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
  private writeChain: Promise<void> = Promise.resolve();
  private liveReadChain: Promise<void> = Promise.resolve();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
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
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    if (!this.path) {
      return;
    }
    const parsed = await readJsonFile<UsageFileShape>(this.path);
    if (!parsed.ok) {
      this.days = new Map();
      this.months = new Map();
      this.liveReads = new Map();
      this.clientLiveReads = new Map();
      return;
    }
    this.days = countsMap(parsed.value.days);
    this.months = countsMap(parsed.value.months);
    this.liveReads = numberMap(parsed.value.live_reads);
    this.clientLiveReads = nestedNumberMap(parsed.value.client_live_reads);
  }

  async recordBilled(kind: BilledCallKind): Promise<void> {
    const run = this.liveReadChain.then(() => this.recordBilledOnce(kind));
    this.liveReadChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async recordBilledOnce(kind: BilledCallKind): Promise<void> {
    await this.load();
    const { day, month } = this.periodKeys();
    this.days.set(day, addCount(this.days.get(day), kind));
    this.months.set(month, addCount(this.months.get(month), kind));
    this.pruneHistory(day, month);
    this.schedulePersist();
  }

  async tryReserveLiveRead(clientId?: string, clientCap?: number): Promise<boolean> {
    const run = this.liveReadChain.then(() => this.reserveLiveReadOnce(clientId, clientCap));
    this.liveReadChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async reserveLiveReadOnce(clientId?: string, clientCap?: number): Promise<boolean> {
    await this.load();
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
    this.schedulePersist();
    return true;
  }

  async releaseLiveRead(clientId?: string): Promise<void> {
    const run = this.liveReadChain.then(() => this.releaseLiveReadOnce(clientId));
    this.liveReadChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async releaseLiveReadOnce(clientId?: string): Promise<void> {
    await this.load();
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
    this.schedulePersist();
  }

  async liveReadsToday(): Promise<number> {
    await this.load();
    return this.liveReads.get(this.periodKeys().day) ?? 0;
  }

  async canMakeLiveRead(clientId?: string, clientCap?: number): Promise<boolean> {
    await this.load();
    const day = this.periodKeys().day;
    if ((this.liveReads.get(day) ?? 0) >= this.liveReadDailyCap) {
      return false;
    }
    const effectiveClientCap = tighteningCap(this.liveReadDailyCap, clientCap);
    if (clientId && effectiveClientCap !== undefined) {
      return (this.clientLiveReads.get(day)?.get(clientId) ?? 0) < effectiveClientCap;
    }
    return true;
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
    await this.load();
    const { day, month } = this.periodKeys();
    return {
      day,
      month,
      day_counts: this.days.get(day) ?? { ...EMPTY_COUNTS },
      month_counts: this.months.get(month) ?? { ...EMPTY_COUNTS },
      live_reads_today: this.liveReads.get(day) ?? 0,
      live_read_daily_cap: this.liveReadDailyCap,
    };
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (this.dirty) {
      await this.persist();
    }
    await this.writeChain;
  }

  private schedulePersist(): void {
    if (!this.path) {
      return;
    }
    this.dirty = true;
    if (this.persistTimer) {
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.persist();
    }, 25);
    this.persistTimer.unref();
  }

  private periodKeys(): { day: string; month: string } {
    const iso = this.now().toISOString();
    return { day: iso.slice(0, 10), month: iso.slice(0, 7) };
  }

  private async persist(): Promise<void> {
    if (!this.path) {
      return;
    }
    this.dirty = false;
    const run = this.writeChain.then(() => this.writeAtomic());
    this.writeChain = run.catch(() => undefined);
    await run;
    if (this.dirty) {
      await this.persist();
    }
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
