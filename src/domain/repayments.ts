import { DAY_KEY_PATTERN } from './plannedPaid';
import type { Currency } from './types';

export type RepaymentTargetType = 'debt' | 'credit';
export type RepaymentCadence = 'once' | 'weekly' | 'biweekly' | 'monthly';

export interface RepaymentSchedule {
  id: string;
  startDay: string;
  cadence: RepaymentCadence;
  amount: number | null;
  currency: Currency;
  settled: Record<string, string>;
  /** The balance was paid off by a confirmed operation on this schedule. */
  completed?: true;
}

export interface RepaymentReference {
  targetType: RepaymentTargetType;
  targetId: string;
  scheduleId: string;
  day: string;
}

const DAY_MS = 86_400_000;

export function isRepaymentDayKey(day: string): boolean {
  if (!DAY_KEY_PATTERN.test(day)) return false;
  const time = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

export function isRepaymentDay(
  schedule: Pick<RepaymentSchedule, 'startDay' | 'cadence'>,
  day: string,
): boolean {
  if (!isRepaymentDayKey(day) || day < schedule.startDay) return false;
  if (schedule.cadence === 'once') return day === schedule.startDay;
  if (schedule.cadence === 'monthly') {
    const date = new Date(`${day}T00:00:00Z`);
    const dayOfMonth = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + 1, 0);
    return dayOfMonth === Math.min(Number(schedule.startDay.slice(8)), date.getUTCDate());
  }
  const difference = (Date.parse(day) - Date.parse(schedule.startDay)) / DAY_MS;
  return difference % (schedule.cadence === 'weekly' ? 7 : 14) === 0;
}
