// v1.1-c: phoneAppPause tells "this running pause came from the phone app" apart from every other pause.
import { describe, expect, it } from 'vitest';
import { clampPhoneAppPause, pauseActive, phoneAppPause } from './pause-state';

const now = new Date('2026-12-15T10:00:00.000Z');
const later = '2026-12-15T14:00:00.000Z';

describe('phoneAppPause', () => {
  it('is true only while paused with both end times set and equal', () => {
    const row = { bot_paused: true, bot_paused_until: later, phone_app_paused_until: new Date(later) };
    expect(pauseActive(row, now)).toBe(true);
    expect(phoneAppPause(row, now)).toBe(true);
  });

  it.each([
    ['resumed', { bot_paused: false, bot_paused_until: null, phone_app_paused_until: later }],
    ['expired', { bot_paused: true, bot_paused_until: '2026-12-15T09:00:00.000Z', phone_app_paused_until: '2026-12-15T09:00:00.000Z' }],
    ['paused until resumed', { bot_paused: true, bot_paused_until: null, phone_app_paused_until: later }],
    ['a longer manual pause', { bot_paused: true, bot_paused_until: '2026-12-16T10:00:00.000Z', phone_app_paused_until: later }],
    ['no phone-app time', { bot_paused: true, bot_paused_until: later, phone_app_paused_until: null }],
    ['no phone-app column', { bot_paused: true, bot_paused_until: later }],
  ])('is false when %s', (_label, row) => {
    expect(phoneAppPause(row, now)).toBe(false);
  });

  it('is false for no row', () => {
    expect(phoneAppPause(null, now)).toBe(false);
    expect(phoneAppPause(undefined, now)).toBe(false);
  });
});

describe('clampPhoneAppPause (AI settings pause field)', () => {
  it('keeps a value typed digit by digit, so 6 then 60 saves 60', () => {
    const typed = ['6', '60'];
    expect(typed.map(clampPhoneAppPause)).toEqual([15, 60]);
    expect(clampPhoneAppPause('120')).toBe(120);
    expect(clampPhoneAppPause('30')).toBe(30);
  });
  it('clamps to whole minutes in 15..1440 and falls back to 240 when empty', () => {
    expect(clampPhoneAppPause('5')).toBe(15);
    expect(clampPhoneAppPause('5000')).toBe(1440);
    expect(clampPhoneAppPause('90.7')).toBe(90);
    expect(clampPhoneAppPause('')).toBe(240);
    expect(clampPhoneAppPause('abc')).toBe(240);
  });
});
