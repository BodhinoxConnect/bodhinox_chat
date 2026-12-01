import { describe, expect, it } from 'vitest';
import { addMonths, fromDay, toDay } from './subscription-dates';

describe('subscription dialog dates', () => {
  it('round-trips a stored timestamp through the day field without changing it', () => {
    const stored = new Date(2026, 0, 15, 10, 30).toISOString();
    expect(toDay(stored)).toBe('2026-01-15');
    expect(fromDay('2026-01-15', stored)).toBe(stored);
    expect(toDay(null)).toBe('');
    expect(fromDay('', stored)).toBeNull();
  });

  it('sends the end of a newly chosen local day', () => {
    expect(fromDay('2027-03-01', null)).toBe(new Date(2027, 2, 1, 23, 59, 59).toISOString());
    expect(fromDay('2027-03-02', new Date(2027, 2, 1, 12).toISOString())).toBe(new Date(2027, 2, 2, 23, 59, 59).toISOString());
  });

  it('extends from the later of the field and today, clamping to the month end', () => {
    const today = new Date(2026, 11, 1, 9);
    expect(addMonths('', 1, today)).toBe('2027-01-01');
    expect(addMonths('2026-06-01', 12, today)).toBe('2027-12-01');
    expect(addMonths('2027-01-31', 1, today)).toBe('2027-02-28');
    expect(addMonths('2028-02-29', 12, today)).toBe('2029-02-28');
  });
});
