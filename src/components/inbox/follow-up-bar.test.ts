import { describe, expect, it } from 'vitest';
import { errorKey, presetTime, toLocalInput } from './follow-up-bar';

describe('presetTime', () => {
  // 14:30 on 12 Nov in India; 04:00 the same day in New York.
  const now = new Date('2026-11-12T09:00:00Z');
  it('adds hours for the short presets', () => {
    expect(presetTime('oneHour', 'Asia/Kolkata', now).getTime() - now.getTime()).toBe(3_600_000);
    expect(presetTime('threeHours', 'Asia/Kolkata', now).getTime() - now.getTime()).toBe(3 * 3_600_000);
  });
  it('means 09:00 workspace time tomorrow and a week on, whatever the browser zone', () => {
    expect(toLocalInput(presetTime('tomorrow', 'Asia/Kolkata', now), 'Asia/Kolkata')).toBe('2026-11-13T09:00');
    expect(presetTime('tomorrow', 'Asia/Kolkata', now).toISOString()).toBe('2026-11-13T03:30:00.000Z');
    expect(toLocalInput(presetTime('nextWeek', 'Asia/Kolkata', now), 'Asia/Kolkata')).toBe('2026-11-19T09:00');
    expect(presetTime('tomorrow', 'America/New_York', now).toISOString()).toBe('2026-11-13T14:00:00.000Z');
  });
});

describe('errorKey', () => {
  it('maps a known code to its message key and anything else to "failed"', () => {
    expect(errorKey('past', ['past', 'tooFar'])).toBe('past');
    expect(errorKey('instagram_account_disconnected', ['past'])).toBe('failed');
    expect(errorKey(undefined, ['past'])).toBe('failed');
  });
});
