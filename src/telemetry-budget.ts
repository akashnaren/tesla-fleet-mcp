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
import { ensureTelemetryStopRoundLock } from "./instance-lock.js";
import { runWithoutLiveReadCap } from "./live-read-context.js";
import { logError } from "./logger.js";
import { redactError } from "./redact.js";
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
  stop?: StopFileState;
}

interface StopFileState {
  pending?: boolean;
  stopped?: boolean;
  threshold_month?: string;
  cooldown_until?: string | null;
  cooldown_ms?: number | null;
  failed_rounds?: number;
}

export const COOLDOWN_BILLING_NOTE =
  "Tesla telemetry config stays active and keeps billing during cooldown.";

export interface TelemetryStopStatus {
  pending: boolean;
  stopped: boolean;
  threshold_month: string | null;
  cooldown_until: string | null;
  cooldown_ms: number | null;
  failed_rounds: number;
  cooldown_billing: string | null;
  blocked_reason: string | null;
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
const stopRetryTimers = new WeakMap<Runtime, NodeJS.Timeout>();
const stopRounds = new WeakMap<Runtime, Promise<string[]>>();
const stopAborts = new WeakMap<Runtime, boolean>();
const emptyAllowlistWarnings = new WeakMap<Runtime, { lastAt: number; suppressed: number }>();
export const SHUTDOWN_BUDGET_MS = 4_000;
const STOP_RETRY_DELAYS_MS = [50, 100, 200];
const STOP_COOLDOWN_BASE_MS = 15 * 60 * 1000;
const STOP_COOLDOWN_CAP_MS = 6 * 60 * 60 * 1000;
export const EMPTY_ALLOWLIST_WARN_INTERVAL_MS = 10 * 60 * 1000;

export class TelemetryBudget {
  private month = "";
  private observed = 0;
  private reservations = new Map<
    string,
    { vins: string[]; worst_case_signals: number; exp: number | null; fleet_size: number }
  >();
  private loaded = false;
  private stopPending = false;
  private stopCompleted = false;
  private stopThresholdMonth = "";
  private stopCooldownUntil: string | null = null;
  private stopCooldownMs: number | null = null;
  private stopFailedRounds = 0;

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

  stopStatus(): TelemetryStopStatus {
    this.load();
    return {
      pending: this.stopPending,
      stopped: this.stopCompleted,
      threshold_month: this.stopThresholdMonth || null,
      cooldown_until: this.stopCooldownUntil,
      cooldown_ms: this.stopCooldownMs,
      failed_rounds: this.stopFailedRounds,
      cooldown_billing: null,
      blocked_reason: null,
    };
  }

  beginStopRound(month: string): void {
    this.load();
    if (!this.stopPending) {
      this.stopThresholdMonth = month;
    }
    this.stopPending = true;
    this.stopCompleted = false;
    this.persist();
  }

  markStopInterrupted(): void {
    this.load();
    if (this.stopCompleted && !this.stopPending) {
      return;
    }
    this.stopPending = true;
    this.stopCompleted = false;
    this.persist();
  }

  markStopSucceeded(): void {
    this.load();
    this.stopPending = false;
    this.stopCompleted = true;
    this.stopCooldownUntil = null;
    this.stopCooldownMs = null;
    this.stopFailedRounds = 0;
    this.persist();
  }

  markStopFailed(now: Date): void {
    this.load();
    this.stopPending = true;
    this.stopCompleted = false;
    this.stopFailedRounds += 1;
    this.stopCooldownMs = stopCooldownMs(this.stopFailedRounds);
    this.stopCooldownUntil = new Date(now.getTime() + this.stopCooldownMs).toISOString();
    this.persist();
  }

  clearCompletedStopIfMonthRolled(month: string): void {
    this.load();
    if (this.stopCompleted && !this.stopPending && this.stopThresholdMonth && this.stopThresholdMonth !== month) {
      this.stopCompleted = false;
      this.persist();
    }
  }

  stopCooldownActive(now: Date): boolean {
    this.load();
    if (!this.stopPending || !this.stopCooldownUntil) {
      return false;
    }
    return now.getTime() < Date.parse(this.stopCooldownUntil);
  }

  stopCooldownRemainingMs(now: Date): number {
    this.load();
    if (!this.stopCooldownUntil) {
      return 0;
    }
    return Math.max(0, Date.parse(this.stopCooldownUntil) - now.getTime());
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
      this.loadStopState(parsed.stop);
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
      `${JSON.stringify(
        {
          month: this.month,
          observed_signals: this.observed,
          reservations,
          stop: {
            pending: this.stopPending,
            stopped: this.stopCompleted,
            threshold_month: this.stopThresholdMonth || undefined,
            cooldown_until: this.stopCooldownUntil,
            cooldown_ms: this.stopCooldownMs,
            failed_rounds: this.stopFailedRounds,
          },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
  }

  private loadStopState(stop: StopFileState | undefined): void {
    if (!stop || typeof stop !== "object") {
      return;
    }
    this.stopPending = stop.pending === true;
    this.stopCompleted = stop.stopped === true;
    this.stopThresholdMonth = typeof stop.threshold_month === "string" ? stop.threshold_month : "";
    this.stopCooldownUntil = typeof stop.cooldown_until === "string" ? stop.cooldown_until : null;
    this.stopCooldownMs = typeof stop.cooldown_ms === "number" ? stop.cooldown_ms : null;
    this.stopFailedRounds = Number(stop.failed_rounds) || 0;
  }
}

function stopCooldownMs(failedRounds: number): number {
  const grown = STOP_COOLDOWN_BASE_MS * 2 ** Math.max(0, failedRounds - 1);
  return Math.min(STOP_COOLDOWN_CAP_MS, grown);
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

export function persistPendingTelemetryStop(runtime: Runtime): void {
  const budget = telemetryBudgetFor(runtime);
  const status = budget.stopStatus();
  if (status.stopped && status.threshold_month === billingMonth(runtime)) {
    return;
  }
  budget.beginStopRound(billingMonth(runtime));
}

export async function stopStreamingWithoutWake(runtime: Runtime): Promise<string[]> {
  if (!ensureTelemetryStopRoundLock(runtime)) {
    logError("Telemetry stop refused: this process does not hold the instance lock.");
    return [];
  }
  persistPendingTelemetryStop(runtime);
  const existing = stopRounds.get(runtime);
  if (existing) {
    return existing;
  }
  let settle!: (value: string[]) => void;
  let fail!: (error: unknown) => void;
  const round = new Promise<string[]>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  stopRounds.set(runtime, round);
  void (async () => {
    try {
      settle(await runStopRound(runtime));
    } catch (error) {
      fail(error);
    } finally {
      if (stopRounds.get(runtime) === round) {
        stopRounds.delete(runtime);
      }
    }
  })();
  return round;
}

async function runStopRound(runtime: Runtime): Promise<string[]> {
  const budget = telemetryBudgetFor(runtime);
  const month = billingMonth(runtime);
  budget.clearCompletedStopIfMonthRolled(month);
  const status = budget.stopStatus();
  if (status.stopped && status.threshold_month === month) {
    return [];
  }
  if (status.pending && budget.stopCooldownActive(runtime.now())) {
    void armTelemetryStopRetry(runtime).catch((error: unknown) => {
      logError(redactError(error));
    });
    return [];
  }
  const vins = telemetryStopVins(runtime);
  if (vins.length === 0) {
    budget.beginStopRound(month);
    logEmptyAllowlistWarning(runtime);
    return [];
  }
  budget.beginStopRound(month);
  const stopped: string[] = [];
  let failed = false;
  for (const vin of vins) {
    const result = await stopVinWithoutWake(runtime, budget, vin);
    if (result === "stopped") {
      stopped.push(vin);
    } else if (result === "failed") {
      failed = true;
    }
  }
  if (stopRoundAborted(runtime)) {
    budget.markStopInterrupted();
    return stopped;
  }
  if (!failed) {
    budget.markStopSucceeded();
    clearTelemetryStopRetry(runtime);
    return stopped;
  }
  budget.markStopFailed(runtime.now());
  const next = budget.stopStatus();
  logError(
    `Telemetry config delete failed after 4 attempts; cooling down ${Math.round((next.cooldown_ms ?? 0) / 60000)} minutes before the next stop round. ${COOLDOWN_BILLING_NOTE}`,
  );
  void armTelemetryStopRetry(runtime).catch((error: unknown) => {
    logError(redactError(error));
  });
  return stopped;
}

export function telemetryStopStatus(runtime: Runtime): TelemetryStopStatus {
  const status = telemetryBudgetFor(runtime).stopStatus();
  const pending = status.pending;
  return {
    ...status,
    cooldown_billing: pending ? COOLDOWN_BILLING_NOTE : null,
    blocked_reason:
      pending && !runtime.config.allowedVins?.length
        ? "Stop is still pending because TESLA_ALLOWED_VINS is empty. No telemetry config delete was sent."
        : null,
  };
}

export function telemetryStopRetryArmed(runtime: Runtime): boolean {
  return stopRetryTimers.has(runtime);
}

export async function armTelemetryStopRetry(runtime: Runtime): Promise<void> {
  if (!runtime.config.longevityEnabled) {
    return;
  }
  const budget = telemetryBudgetFor(runtime);
  const status = budget.stopStatus();
  if (!status.pending) {
    clearTelemetryStopRetry(runtime);
    return;
  }
  const remaining = budget.stopCooldownRemainingMs(runtime.now());
  const existing = stopRetryTimers.get(runtime);
  if (existing) {
    clearTimeout(existing);
    stopRetryTimers.delete(runtime);
  }
  if (remaining <= 0) {
    startBackgroundStopRound(runtime);
    return;
  }
  const timer = setTimeout(() => {
    stopRetryTimers.delete(runtime);
    startBackgroundStopRound(runtime);
  }, remaining);
  timer.unref();
  stopRetryTimers.set(runtime, timer);
}

export async function waitForTelemetryStopRound(runtime: Runtime, timeoutMs?: number): Promise<void> {
  const existing = stopRounds.get(runtime);
  if (!existing) {
    return;
  }
  try {
    if (timeoutMs === undefined) {
      await existing;
      return;
    }
    await Promise.race([
      existing.then(() => undefined),
      new Promise<void>((resolve) => {
        setTimeout(resolve, Math.max(0, timeoutMs));
      }),
    ]);
  } catch (error) {
    logError(redactError(error));
  }
}

export function abortTelemetryStopRound(runtime: Runtime): void {
  stopAborts.set(runtime, true);
  clearTelemetryStopRetry(runtime);
  const budget = telemetryBudgetFor(runtime);
  const status = budget.stopStatus();
  if (status.pending || stopRounds.has(runtime)) {
    budget.markStopInterrupted();
  }
}

function stopRoundAborted(runtime: Runtime): boolean {
  return stopAborts.get(runtime) === true;
}

function startBackgroundStopRound(runtime: Runtime): void {
  void resumePendingTelemetryStop(runtime).catch((error: unknown) => {
    logError(redactError(error));
  });
}

function logEmptyAllowlistWarning(runtime: Runtime): void {
  const now = runtime.now().getTime();
  const state = emptyAllowlistWarnings.get(runtime) ?? { lastAt: 0, suppressed: 0 };
  if (state.lastAt !== 0 && now - state.lastAt < EMPTY_ALLOWLIST_WARN_INTERVAL_MS) {
    state.suppressed += 1;
    emptyAllowlistWarnings.set(runtime, state);
    return;
  }
  const suppressed = state.suppressed;
  emptyAllowlistWarnings.set(runtime, { lastAt: now, suppressed: 0 });
  const suppressedNote = suppressed > 0 ? ` Suppressed ${suppressed} similar warnings.` : "";
  logError(
    `Telemetry stop is still pending because TESLA_ALLOWED_VINS is empty. No telemetry config delete was sent. ${COOLDOWN_BILLING_NOTE}${suppressedNote}`,
  );
}

export async function resumePendingTelemetryStop(runtime: Runtime): Promise<void> {
  const budget = telemetryBudgetFor(runtime);
  if (!budget.stopStatus().pending) {
    return;
  }
  if (budget.stopCooldownActive(runtime.now())) {
    armTelemetryStopRetry(runtime);
    return;
  }
  await stopStreamingWithoutWake(runtime);
}

export function clearTelemetryStopRetry(runtime: Runtime): void {
  const timer = stopRetryTimers.get(runtime);
  if (timer) {
    clearTimeout(timer);
    stopRetryTimers.delete(runtime);
  }
}

function billingMonth(runtime: Runtime): string {
  return runtime.now().toISOString().slice(0, 7);
}

async function stopVinWithoutWake(
  runtime: Runtime,
  budget: TelemetryBudget,
  vin: string,
): Promise<"stopped" | "idle" | "failed"> {
  for (let attempt = 0; attempt <= STOP_RETRY_DELAYS_MS.length; attempt += 1) {
    if (stopRoundAborted(runtime)) {
      return "failed";
    }
    try {
      const current = await runWithoutLiveReadCap(() =>
        runtime.client.fleetGet(`/api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`),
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
