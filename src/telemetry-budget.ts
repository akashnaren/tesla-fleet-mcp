import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadOrCreateHashKey } from "./call-friction-log.js";
import {
  DEFAULT_BILLING_MARGIN_USD,
  DEFAULT_MONTHLY_CREDIT_USD,
  DEFAULT_SIGNAL_BUDGET,
  FLEET_API_PRICES_USD,
  STREAMING_SIGNALS_PER_USD,
  estimateUsageUsd,
} from "./api-pricing.js";
import { isLongevityConfigField, LONGEVITY_CONFIG_FIELDS } from "./longevity-signals.js";
import type { Runtime } from "./runtime.js";
import { worstCaseWindowSeconds, type ReceiveSchedule } from "./telemetry-schedule.js";
import { AppError } from "./types.js";

export const STREAMING_SIGNAL_USD = 1 / STREAMING_SIGNALS_PER_USD;
export const MONTHLY_DISCOUNT_USD = DEFAULT_MONTHLY_CREDIT_USD;
export const BUDGET_STOP_RATIO = 0.9;
export const PREFERRED_INTERVAL_SECONDS = 60;
export { DEFAULT_BILLING_MARGIN_USD, DEFAULT_SIGNAL_BUDGET, STREAMING_SIGNALS_PER_USD };
const SECONDS_PER_SIGNAL_FLOOR = 1;

export interface TelemetryFieldConfig {
  interval_seconds?: unknown;
  resend_interval_seconds?: unknown;
  include_fields?: unknown;
}

export interface TelemetryConfigShape {
  fields?: unknown;
  alert_types?: unknown;
  exp?: unknown;
  [key: string]: unknown;
}

interface BudgetFileShape {
  month?: string;
  observed_signals?: number;
  reservations?: Record<
    string,
    { vins: string[]; worst_case_signals: number; exp: number | null; fleet_size?: number }
  >;
}

export interface BudgetSnapshot {
  month: string;
  signal_budget: number;
  observed_signals: number;
  reserved_signals: number;
  remaining_signals: number;
  margin_usd: number;
  discount_usd: number;
  local_usage_usd: number;
}

export interface LongevityCostPlan {
  fleet_size: number;
  field_count: number;
  preferred_interval_seconds: number;
  interval_seconds: number;
  interval_lengthened: boolean;
  window_hours: number;
  worst_case_signals: number;
  worst_case_usd: number;
  signal_budget: number;
}

const memoryBudgets = new WeakMap<Runtime, TelemetryBudget>();
const stoppedStreaming = new WeakMap<Runtime, boolean>();
const stoppedStreamingMonth = new WeakMap<Runtime, string>();
const STOP_RETRY_DELAYS_MS = [50, 100, 200];

export class TelemetryBudget {
  private month = "";
  private observed = 0;
  private reservations = new Map<
    string,
    { vins: string[]; worst_case_signals: number; exp: number | null; fleet_size: number }
  >();
  private loaded = false;

  private hashKey: Buffer | undefined;

  constructor(
    private readonly path: string | undefined,
    private readonly signalBudget: number,
    private readonly marginUsd: number,
    private readonly now: () => Date = () => new Date(),
    private readonly keyPath: string | undefined = undefined,
  ) {}

  snapshot(localUsageUsd: number): BudgetSnapshot {
    this.load();
    this.rollMonth();
    const reserved = this.reservedSignals();
    const cap = this.effectiveSignalCap(localUsageUsd);
    return {
      month: this.month,
      signal_budget: cap,
      observed_signals: this.observed,
      reserved_signals: reserved,
      remaining_signals: Math.max(0, cap - Math.max(this.observed, reserved)),
      margin_usd: this.marginUsd,
      discount_usd: MONTHLY_DISCOUNT_USD,
      local_usage_usd: localUsageUsd,
    };
  }

  assertCreateAllowed(
    vins: string[],
    config: TelemetryConfigShape,
    localUsageUsd: number,
    worstCaseOverride?: number,
  ): number {
    this.load();
    this.rollMonth();
    const worstCase = worstCaseOverride ?? worstCaseSignals(vins, config, this.now());
    const snap = this.snapshot(localUsageUsd);
    const projected = Math.max(this.observed, this.reservedSignalsExcept(vins)) + worstCase;
    if (worstCase > 0 && projected > snap.signal_budget) {
      throw new AppError(
        "telemetry_budget_exceeded",
        "This Fleet Telemetry config's worst-case signal count would exceed the remaining monthly budget.",
        {
          worst_case_signals: worstCase,
          remaining_signals: snap.remaining_signals,
          signal_budget: snap.signal_budget,
          retryable: false,
        },
      );
    }
    return worstCase;
  }

  recordCreate(vins: string[], config: TelemetryConfigShape, worstCase: number, fleetSize = vins.length): void {
    this.load();
    this.rollMonth();
    const hashed = vins.map((vin) => this.hashVin(vin));
    for (const vin of vins) {
      this.dropVin(vin);
    }
    this.reservations.set(reservationKey(hashed), {
      vins: hashed,
      worst_case_signals: worstCase,
      exp: expiryUnix(config.exp),
      fleet_size: Math.max(1, fleetSize),
    });
    this.persist();
  }

  assertFleetRewrite(vins: string[], fleetSize: number): void {
    this.load();
    this.rollMonth();
    const stale = [...this.reservations.values()].some((reservation) => reservation.fleet_size < fleetSize);
    if (!stale) {
      return;
    }
    const rewriting = new Set(vins.map((vin) => this.hashVin(vin)));
    const missing = this.configuredVins().filter((vin) => !rewriting.has(vin));
    if (missing.length > 0) {
      throw new AppError(
        "telemetry_fleet_grew",
        "The allowed car count grew. Recreate telemetry config for every car this server already configured, in one call, so each interval matches the new fleet size.",
        { configured_vins: this.configuredVins().length, fleet_size: fleetSize, retryable: false },
      );
    }
  }

  recordDelete(vin: string): void {
    this.load();
    this.dropVin(vin);
    this.persist();
  }

  recordObserved(signals: number): void {
    if (signals <= 0) {
      return;
    }
    this.load();
    this.rollMonth();
    this.observed += signals;
    this.persist();
  }

  shouldStopStreaming(localUsageUsd: number): boolean {
    const snap = this.snapshot(localUsageUsd);
    return snap.signal_budget > 0 && this.observed >= Math.floor(snap.signal_budget * BUDGET_STOP_RATIO);
  }

  configuredVins(): string[] {
    this.load();
    const vins = new Set<string>();
    for (const reservation of this.reservations.values()) {
      for (const vin of reservation.vins) {
        vins.add(vin);
      }
    }
    return [...vins];
  }

  private effectiveSignalCap(localUsageUsd: number): number {
    const remainingDiscount = Math.max(0, MONTHLY_DISCOUNT_USD - localUsageUsd - this.marginUsd);
    const fromDiscount = Math.floor(remainingDiscount * STREAMING_SIGNALS_PER_USD);
    return Math.max(0, Math.min(this.signalBudget, fromDiscount));
  }

  private reservedSignals(): number {
    return this.reservedSignalsExcept([]);
  }

  private reservedSignalsExcept(vins: string[]): number {
    const skip = new Set(vins.map((vin) => this.hashVin(vin)));
    const nowUnix = Math.floor(this.now().getTime() / 1000);
    let total = 0;
    for (const reservation of this.reservations.values()) {
      if (reservation.exp !== null && reservation.exp <= nowUnix) {
        continue;
      }
      if (reservation.vins.every((vin) => skip.has(vin))) {
        continue;
      }
      total += reservation.worst_case_signals;
    }
    return total;
  }

  private dropVin(vin: string): void {
    const hashed = this.hashVin(vin);
    for (const [key, reservation] of this.reservations) {
      reservation.vins = reservation.vins.filter((item) => item !== hashed && item !== vin.trim().toUpperCase());
      if (reservation.vins.length === 0) {
        this.reservations.delete(key);
      }
    }
  }

  private rollMonth(): void {
    const month = this.now().toISOString().slice(0, 7);
    if (this.month === month) {
      return;
    }
    this.month = month;
    this.observed = 0;
    this.reservations.clear();
    this.persist();
  }

  private load(): void {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    this.month = this.now().toISOString().slice(0, 7);
    if (!this.path) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as BudgetFileShape;
      if (parsed.month === this.month) {
        this.observed = Number(parsed.observed_signals) || 0;
        for (const [key, value] of Object.entries(parsed.reservations ?? {})) {
          if (value && Array.isArray(value.vins)) {
            this.reservations.set(key, {
              vins: value.vins.map((vin) => this.normalizeStoredVin(vin)),
              worst_case_signals: Number(value.worst_case_signals) || 0,
              exp: typeof value.exp === "number" ? value.exp : null,
              fleet_size: Number(value.fleet_size) || value.vins.length,
            });
          }
        }
      }
    } catch {
      // Missing or unreadable budget files start empty.
    }
  }

  private hashVin(vin: string): string {
    return createHmac("sha256", this.requireHashKey()).update(vin.trim().toUpperCase()).digest("hex");
  }

  private normalizeStoredVin(vin: string): string {
    return looksLikeVin(vin) ? this.hashVin(vin) : vin.trim().toLowerCase();
  }

  private requireHashKey(): Buffer {
    if (!this.hashKey) {
      this.hashKey = loadOrCreateHashKey(this.keyPath);
    }
    return this.hashKey;
  }

  private persist(): void {
    if (!this.path) {
      return;
    }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const reservations: BudgetFileShape["reservations"] = {};
    for (const [key, value] of this.reservations) {
      reservations[key] = value;
    }
    writeFileSync(
      this.path,
      `${JSON.stringify({ month: this.month, observed_signals: this.observed, reservations }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
}

export function telemetryBudgetFor(runtime: Runtime): TelemetryBudget {
  const existing = memoryBudgets.get(runtime);
  if (existing) {
    return existing;
  }
  const created = new TelemetryBudget(
    runtime.config.telemetryBudgetFile,
    runtime.config.telemetrySignalBudget,
    runtime.config.telemetryBillingMarginUsd,
    () => runtime.now(),
    runtime.config.tokensFile ? join(dirname(runtime.config.tokensFile), "call-friction.key") : undefined,
  );
  memoryBudgets.set(runtime, created);
  return created;
}

export async function localUsageUsd(runtime: Runtime): Promise<number> {
  const usage = await runtime.usage.snapshot();
  return estimateUsageUsd(usage.month_counts);
}

export function receiveScheduleFrom(runtime: Runtime): ReceiveSchedule {
  return {
    startHour: runtime.config.telemetryReceiveStartHour,
    endHour: runtime.config.telemetryReceiveEndHour,
    timeZone: runtime.config.telemetryReceiveTimeZone,
  };
}

export function fleetSizeFor(runtime: Runtime, vins: string[]): number {
  if (runtime.config.allowedVins?.length) {
    return runtime.config.allowedVins.length;
  }
  return Math.max(1, vins.length);
}

export function planLongevityCost(
  fleetSize: number,
  fieldCount: number,
  signalBudget: number,
  schedule: ReceiveSchedule,
): LongevityCostPlan {
  const windowSeconds = worstCaseWindowSeconds(schedule);
  const windowHours = 24;
  let interval = PREFERRED_INTERVAL_SECONDS;
  const worstAt = (seconds: number) => fleetSize * fieldCount * (Math.ceil(windowSeconds / seconds) + 1);
  while (fieldCount > 0 && worstAt(interval) >= signalBudget) {
    interval += 1;
    if (interval > 86_400) {
      throw new AppError("telemetry_budget_exceeded", "No interval keeps the longevity config under the monthly signal cap.");
    }
  }
  const worst = fieldCount > 0 ? worstAt(interval) : 0;
  return {
    fleet_size: fleetSize,
    field_count: fieldCount,
    preferred_interval_seconds: PREFERRED_INTERVAL_SECONDS,
    interval_seconds: interval,
    interval_lengthened: interval > PREFERRED_INTERVAL_SECONDS,
    window_hours: windowHours,
    worst_case_signals: worst,
    worst_case_usd: worst / STREAMING_SIGNALS_PER_USD,
    signal_budget: signalBudget,
  };
}

export function constrainLongevityConfig(
  config: TelemetryConfigShape,
  fleetSize: number,
  signalBudget: number,
  schedule: ReceiveSchedule,
): { config: TelemetryConfigShape; plan: LongevityCostPlan } {
  const fields = asFieldMap(config.fields);
  const names = Object.keys(fields);
  if (names.length === 0) {
    return {
      config,
      plan: planLongevityCost(fleetSize, 0, signalBudget, schedule),
    };
  }
  if (Array.isArray(config.alert_types) && config.alert_types.length > 0) {
    throw new AppError("telemetry_fields_not_allowed", "Longevity configs cannot include alert_types.");
  }
  if (config.delivery_policy !== undefined) {
    throw new AppError(
      "telemetry_fields_not_allowed",
      "Longevity configs cannot set delivery_policy. Unacknowledged resends would bill signals the interval cap does not count.",
    );
  }
  for (const name of names) {
    if (!isLongevityConfigField(name)) {
      throw new AppError("telemetry_fields_not_allowed", "Longevity configs may send only the minimal field set.", {
        field: name,
        allowed_fields: [...LONGEVITY_CONFIG_FIELDS],
      });
    }
    const field = fields[name]!;
    if (field.include_fields !== undefined || field.resend_interval_seconds !== undefined) {
      throw new AppError(
        "telemetry_fields_not_allowed",
        "Longevity configs cannot use include_fields or resend_interval_seconds.",
      );
    }
  }
  const plan = planLongevityCost(fleetSize, names.length, signalBudget, schedule);
  const nextFields: Record<string, Record<string, unknown>> = {};
  for (const [name, field] of Object.entries(fields)) {
    const current = positiveNumber(field.interval_seconds) ?? PREFERRED_INTERVAL_SECONDS;
    nextFields[name] = {
      ...(field as Record<string, unknown>),
      interval_seconds: Math.max(current, plan.interval_seconds),
    };
  }
  return { config: { ...config, fields: nextFields }, plan };
}

export function worstCaseSignals(vins: string[], config: TelemetryConfigShape, now: Date): number {
  const fields = asFieldMap(config.fields);
  const horizon = horizonSeconds(config.exp, now);
  let perVin = 0;
  for (const field of Object.values(fields)) {
    perVin += fieldWorstCase(field, horizon);
  }
  const alerts = Array.isArray(config.alert_types) ? config.alert_types.length : 0;
  if (alerts > 0) {
    perVin += alerts * (Math.ceil(horizon / 3600) + 1);
  }
  return perVin * Math.max(1, vins.length);
}

export function worstCaseLongevitySignals(
  fleetSize: number,
  config: TelemetryConfigShape,
  schedule: ReceiveSchedule,
): number {
  const fields = asFieldMap(config.fields);
  const windowSeconds = worstCaseWindowSeconds(schedule);
  let perVin = 0;
  for (const field of Object.values(fields)) {
    const interval = positiveNumber(field.interval_seconds) ?? PREFERRED_INTERVAL_SECONDS;
    perVin += Math.ceil(windowSeconds / Math.max(SECONDS_PER_SIGNAL_FLOOR, interval)) + 1;
  }
  return perVin * Math.max(1, fleetSize);
}

export function countPayloadSignals(payload: unknown): number {
  if (!payload || typeof payload !== "object") {
    return 0;
  }
  const record = payload as Record<string, unknown>;
  const data = record.data ?? record.Data ?? record;
  if (Array.isArray(data)) {
    return data.length;
  }
  if (data && typeof data === "object") {
    return Object.keys(data as Record<string, unknown>).filter((key) => key.toLowerCase() !== "vin").length;
  }
  return 0;
}

export async function stopStreamingWithoutWake(runtime: Runtime): Promise<string[]> {
  clearStopIfMonthRolled(runtime);
  if (stoppedStreaming.get(runtime)) {
    return [];
  }
  const budget = telemetryBudgetFor(runtime);
  const stopped: string[] = [];
  let failed = false;
  for (const vin of telemetryStopVins(runtime)) {
    const result = await stopVinWithoutWake(runtime, budget, vin);
    if (result === "stopped") {
      stopped.push(vin);
    } else if (result === "failed") {
      failed = true;
    }
  }
  if (!failed) {
    stoppedStreaming.set(runtime, true);
    stoppedStreamingMonth.set(runtime, billingMonth(runtime));
  }
  return stopped;
}

function billingMonth(runtime: Runtime): string {
  return runtime.now().toISOString().slice(0, 7);
}

function clearStopIfMonthRolled(runtime: Runtime): void {
  const stoppedMonth = stoppedStreamingMonth.get(runtime);
  if (stoppedMonth && stoppedMonth !== billingMonth(runtime)) {
    stoppedStreaming.delete(runtime);
    stoppedStreamingMonth.delete(runtime);
  }
}

async function stopVinWithoutWake(
  runtime: Runtime,
  budget: TelemetryBudget,
  vin: string,
): Promise<"stopped" | "idle" | "failed"> {
  for (let attempt = 0; attempt <= STOP_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const current = await runtime.client.fleetGet(
        `/api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`,
      );
      if (!hasActiveTelemetryConfig(current)) {
        return "idle";
      }
      await runtime.client.fleetDelete(`/api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`);
      budget.recordDelete(vin);
      return "stopped";
    } catch {
      const delay = STOP_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        return "failed";
      }
      await sleep(delay);
    }
  }
  return "failed";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function telemetryStopVins(runtime: Runtime): string[] {
  return runtime.config.allowedVins?.length ? [...runtime.config.allowedVins] : [];
}

export function hasActiveTelemetryConfig(data: unknown): boolean {
  if (!data || typeof data !== "object") {
    return false;
  }
  const record = data as Record<string, unknown>;
  const response = record.response && typeof record.response === "object" ? (record.response as Record<string, unknown>) : record;
  const config = response.config;
  if (config && typeof config === "object" && !Array.isArray(config)) {
    return Object.keys(config as Record<string, unknown>).length > 0;
  }
  return response.synced === true;
}

function fieldWorstCase(field: TelemetryFieldConfig, horizonSeconds: number): number {
  const interval = positiveNumber(field.interval_seconds) ?? SECONDS_PER_SIGNAL_FLOOR;
  const resend = positiveNumber(field.resend_interval_seconds);
  const emits = Math.ceil(horizonSeconds / Math.max(SECONDS_PER_SIGNAL_FLOOR, interval)) + 1;
  const resends = resend ? Math.ceil(horizonSeconds / Math.max(SECONDS_PER_SIGNAL_FLOOR, resend)) + 1 : 0;
  const included = Array.isArray(field.include_fields) ? field.include_fields.length : 0;
  return Math.max(emits, resends) * (1 + included);
}

function horizonSeconds(exp: unknown, now: Date): number {
  const expiry = expiryUnix(exp);
  const nowUnix = Math.floor(now.getTime() / 1000);
  if (expiry !== null) {
    return Math.max(0, expiry - nowUnix);
  }
  const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0);
  return Math.max(0, Math.ceil((monthEnd - now.getTime()) / 1000));
}

function expiryUnix(exp: unknown): number | null {
  return typeof exp === "number" && Number.isFinite(exp) ? Math.floor(exp) : null;
}

function asFieldMap(fields: unknown): Record<string, TelemetryFieldConfig> {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return {};
  }
  const output: Record<string, TelemetryFieldConfig> = {};
  for (const [name, value] of Object.entries(fields as Record<string, unknown>)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      output[name] = value as TelemetryFieldConfig;
    }
  }
  return output;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function reservationKey(vins: string[]): string {
  return [...vins].sort().join(",");
}

function looksLikeVin(value: string): boolean {
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(value.trim().toUpperCase());
}

export { FLEET_API_PRICES_USD };
