import { describe, expect, it } from 'vitest';
import { voiceLiveCallLimits, VOICE_BODY_CAPS, VOICE_LINE_RATE, VOICE_ROUTE_RATES, VOICE_ROUTES } from './limits';

describe('voiceLiveCallLimits', () => {
  it('is 5 for the platform and 3 per workspace when nothing is set', () => {
    expect(voiceLiveCallLimits({})).toEqual({ platform: 5, workspace: 3 });
  });

  it.each(['', ' ', '0', '-1', '-500', 'text', 'unlimited', 'Infinity', 'NaN', '1e2', '0x10', '2.5', '501', '99999999999999999999', '5 calls'])(
    'falls back to the default for %j, never to no limit', (value) => {
      expect(voiceLiveCallLimits({ VOICE_MAX_LIVE_CALLS: value, VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: value })).toEqual({ platform: 5, workspace: 3 });
    });

  it('takes whole numbers from 1 to 500, each variable on its own', () => {
    expect(voiceLiveCallLimits({ VOICE_MAX_LIVE_CALLS: ' 20 ', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '1' })).toEqual({ platform: 20, workspace: 1 });
    expect(voiceLiveCallLimits({ VOICE_MAX_LIVE_CALLS: '500' })).toEqual({ platform: 500, workspace: 3 });
  });
});

it('every route has a finite size and rate', () => {
  expect(VOICE_BODY_CAPS.turns).toBe(131_072);
  for (const route of VOICE_ROUTES) {
    expect(VOICE_BODY_CAPS[route], route).toBeGreaterThanOrEqual(1_024);
    expect(VOICE_BODY_CAPS[route], route).toBeLessThanOrEqual(131_072);
    expect(VOICE_ROUTE_RATES[route].limit, route).toBeGreaterThan(0);
    expect(VOICE_ROUTE_RATES[route].windowMs, route).toBe(60_000);
  }
  expect(VOICE_LINE_RATE).toEqual({ limit: 30, windowMs: 60_000 });
});
