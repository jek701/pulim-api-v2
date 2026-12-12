import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { isRepaymentDay, isRepaymentDayKey } from '../../src/domain/repayments';
import { repaymentScheduleSchema } from '../../src/domain/schemas';

describe('repayment rules', () => {
  it('validates calendar dates instead of accepting a normalized invalid day', () => {
    expect(isRepaymentDayKey('2028-02-29')).toBe(true);
    expect(isRepaymentDayKey('2027-02-29')).toBe(false);
    expect(isRepaymentDayKey('2027-4-01')).toBe(false);
  });

  it('repeats every 14 calendar days from the anchor and accepts a one-time anchor only', () => {
    const startDay = '2027-03-07';
    expect(isRepaymentDay({ startDay, cadence: 'biweekly' }, '2027-03-21')).toBe(true);
    expect(isRepaymentDay({ startDay, cadence: 'biweekly' }, '2027-03-14')).toBe(false);
    expect(isRepaymentDay({ startDay, cadence: 'once' }, startDay)).toBe(true);
    expect(isRepaymentDay({ startDay, cadence: 'once' }, '2027-03-21')).toBe(false);
  });

  it('clamps monthly dates without drifting away from the original day', () => {
    const schedule = { startDay: '2027-01-31', cadence: 'monthly' as const };
    expect(isRepaymentDay(schedule, '2027-02-28')).toBe(true);
    expect(isRepaymentDay(schedule, '2027-03-28')).toBe(false);
    expect(isRepaymentDay(schedule, '2027-03-31')).toBe(true);
    expect(isRepaymentDay(schedule, '2026-12-31')).toBe(false);
  });

  it('accepts full balance only once and strips server-managed state', () => {
    const input = {
      id: randomUUID(),
      expectedScheduleId: null,
      startDay: '2027-01-31',
      cadence: 'once',
      amount: null,
      currency: 'UZS',
      completed: true,
      settled: { '2027-01-31': 'tx' },
    };
    const parsed = repaymentScheduleSchema.parse(input);
    expect(parsed).not.toHaveProperty('completed');
    expect(parsed).not.toHaveProperty('settled');
    expect(repaymentScheduleSchema.safeParse({ ...input, cadence: 'weekly' }).success).toBe(false);
    expect(repaymentScheduleSchema.safeParse({ ...input, amount: 0.001 }).success).toBe(false);
  });
});
