import { describe, expect, it } from 'vitest';
import { adFreeWindow, FREE_WINDOW_MS, formatRemaining, REPLY_WITHIN_MS } from './free-window';

const at = '2027-01-10T10:00:00.000Z';
const t0 = Date.parse(at);
const iso = (ms: number) => new Date(ms).toISOString();

describe('adFreeWindow', () => {
  it('is none without a valid referral or with an invalid reply time', () => {
    expect(adFreeWindow(null, null, t0)).toEqual({ state: 'none' });
    expect(adFreeWindow('nope', null, t0)).toEqual({ state: 'none' });
    expect(adFreeWindow(at, 'nope', t0)).toEqual({ state: 'none' });
  });

  it('waits for the first reply until 24 hours after the ad chat', () => {
    expect(adFreeWindow(at, null, t0 + REPLY_WITHIN_MS - 60_000)).toEqual({ state: 'awaiting_reply', remainingMs: 60_000 });
    expect(adFreeWindow(at, null, t0 + REPLY_WITHIN_MS)).toEqual({ state: 'missed' });
  });

  it('counts 72 hours from the first reply, not from the ad chat', () => {
    const reply = t0 + REPLY_WITHIN_MS;
    expect(adFreeWindow(at, iso(reply), reply + FREE_WINDOW_MS - 1)).toEqual({ state: 'open', remainingMs: 1 });
    expect(adFreeWindow(at, iso(reply), reply + FREE_WINDOW_MS)).toEqual({ state: 'ended' });
  });

  it('never shows more than 72 hours when the browser clock is behind', () => {
    expect(adFreeWindow(at, iso(t0 + 5000), t0)).toEqual({ state: 'open', remainingMs: FREE_WINDOW_MS });
  });
});

it('formatRemaining rounds down and is never negative', () => {
  expect(formatRemaining(71 * 3_600_000 + 20 * 60_000 + 59_999)).toEqual({ hours: 71, minutes: 20 });
  expect(formatRemaining(59_999)).toEqual({ hours: 0, minutes: 0 });
  expect(formatRemaining(-5)).toEqual({ hours: 0, minutes: 0 });
});
