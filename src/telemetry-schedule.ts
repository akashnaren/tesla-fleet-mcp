import { isPacificRestWindow } from "./call-friction-log.js";
import { AppError } from "./types.js";

export const DEFAULT_RECEIVE_START_HOUR = 7;
export const DEFAULT_RECEIVE_END_HOUR = 20;
export const DEFAULT_RECEIVE_TIME_ZONE = "America/Los_Angeles";
export const WORST_CASE_MONTH_DAYS = 31;
/** Cars keep generating signals while the receiver is down and Tesla bills them on delivery. */
export const BILLING_HOURS_PER_DAY = 24;

export interface ReceiveSchedule {
  startHour: number;
  endHour: number;
  timeZone: string;
}

export function receiveWindowHours(schedule: ReceiveSchedule): number {
  if (schedule.startHour === schedule.endHour) {
    return 24;
  }
  if (schedule.startHour < schedule.endHour) {
    return schedule.endHour - schedule.startHour;
  }
  return 24 - schedule.startHour + schedule.endHour;
}

export function validateReceiveSchedule(schedule: ReceiveSchedule): void {
  if (schedule.timeZone !== DEFAULT_RECEIVE_TIME_ZONE) {
    throw new AppError(
      "telemetry_schedule_invalid",
      "Telemetry receive time zone must be America/Los_Angeles so the window matches the rest timers.",
    );
  }
  try {
    hourInZone(new Date(), schedule.timeZone);
  } catch {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive time zone is not a valid IANA zone.");
  }
  if (
    !Number.isInteger(schedule.startHour) ||
    !Number.isInteger(schedule.endHour) ||
    schedule.startHour < 0 ||
    schedule.startHour > 23 ||
    schedule.endHour < 1 ||
    schedule.endHour > 24
  ) {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive hours must be whole hours in range.");
  }
  if (schedule.startHour === schedule.endHour) {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive hours cannot be equal.");
  }
  if (schedule.startHour === 0 && schedule.endHour === 24) {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive hours cannot cover 24 hours.");
  }
  if (receiveWindowHours(schedule) >= 24) {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive hours cannot cover 24 hours.");
  }
  if (schedule.startHour > schedule.endHour) {
    throw new AppError("telemetry_schedule_invalid", "Telemetry receive hours cannot wrap past midnight.");
  }
  if (schedule.startHour !== DEFAULT_RECEIVE_START_HOUR || schedule.endHour !== DEFAULT_RECEIVE_END_HOUR) {
    throw new AppError(
      "telemetry_schedule_invalid",
      "Telemetry receive hours must stay 7 AM to 8 PM Pacific, the inverse of the rest window.",
    );
  }
}

export function isTelemetryReceiveWindow(now: Date, schedule: ReceiveSchedule): boolean {
  try {
    validateReceiveSchedule(schedule);
  } catch {
    return false;
  }
  return !isPacificRestWindow(now);
}

export function worstCaseWindowSeconds(_schedule?: ReceiveSchedule, days = WORST_CASE_MONTH_DAYS): number {
  return days * BILLING_HOURS_PER_DAY * 3600;
}

function hourInZone(now: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  }).format(now);
  return Number.parseInt(hour, 10);
}
