export const DEFAULT_RECEIVE_START_HOUR = 7;
export const DEFAULT_RECEIVE_END_HOUR = 20;
export const DEFAULT_RECEIVE_TIME_ZONE = "America/Los_Angeles";
export const WORST_CASE_MONTH_DAYS = 31;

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

export function isTelemetryReceiveWindow(now: Date, schedule: ReceiveSchedule): boolean {
  if (schedule.startHour === 0 && schedule.endHour === 24) {
    return true;
  }
  const hour = hourInZone(now, schedule.timeZone);
  if (schedule.startHour < schedule.endHour) {
    return hour >= schedule.startHour && hour < schedule.endHour;
  }
  return hour >= schedule.startHour || hour < schedule.endHour;
}

export function worstCaseWindowSeconds(schedule: ReceiveSchedule, days = WORST_CASE_MONTH_DAYS): number {
  return days * receiveWindowHours(schedule) * 3600;
}

function hourInZone(now: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  }).format(now);
  return Number.parseInt(hour, 10);
}
