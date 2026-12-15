// v1.1-c: phoneAppPause tells "this running pause came from the phone app" apart from every other pause.
import { describe, expect, it } from 'vitest';
import { pauseActive, phoneAppPause } from './pause-state';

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
