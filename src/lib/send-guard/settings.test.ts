import { describe, expect, it } from 'vitest';
import { parseSendGuardInput, SEND_GUARD_DEFAULTS, sendGuardSettingsJson } from './settings';

const valid = { quiet_hours_enabled: true, quiet_start: '21:00', quiet_end: '09:00', weekly_marketing_limit: null as unknown };

describe('parseSendGuardInput', () => {
  it('reads the defaults back, with null meaning no limit', () => {
    expect(parseSendGuardInput(valid)).toEqual(SEND_GUARD_DEFAULTS);
    expect(sendGuardSettingsJson(SEND_GUARD_DEFAULTS)).toEqual(valid);
    expect(parseSendGuardInput({ ...valid, quiet_hours_enabled: false, weekly_marketing_limit: 50 }))
      .toEqual({ ...SEND_GUARD_DEFAULTS, quietHoursEnabled: false, weeklyMarketingLimit: 50 });
  });

  it.each<[Record<string, unknown>, string]>([
    [{ quiet_end: '21:00' }, 'invalid_quiet_hours'], [{ quiet_start: '24:00' }, 'invalid_quiet_hours'], [{ quiet_start: 1260 }, 'invalid_quiet_hours'],
    [{ quiet_end: undefined }, 'invalid_quiet_hours'], [{ quiet_hours_enabled: 'yes' }, 'invalid_quiet_hours'],
    ...[0, 51, 2.5, '3', undefined].map((weekly_marketing_limit) => [{ weekly_marketing_limit }, 'invalid_limit'] as [Record<string, unknown>, string]),
  ])('refuses %j', (patch, code) => {
    expect(() => parseSendGuardInput({ ...valid, ...patch })).toThrow(expect.objectContaining({ code }));
  });

  it.each<[Record<string, unknown>, string]>([[{ quiet_start: '' }, 'missing_quiet_start'], [{ quiet_end: '' }, 'missing_quiet_end'], [{ quiet_start: '', quiet_end: '' }, 'missing_quiet_start']])(
    'names the missing time: %j', (patch, code) => {
      expect(() => parseSendGuardInput({ ...valid, ...patch })).toThrow(expect.objectContaining({ code }));
    });

  it.each([{ quiet_start: '' }, { quiet_end: '' }, { quiet_end: '21:00' }])('with quiet hours off, %j does not block saving and keeps the stored times', (patch) => {
    expect(parseSendGuardInput({ ...valid, ...patch, quiet_hours_enabled: false, weekly_marketing_limit: 2 }))
      .toEqual({ quietHoursEnabled: false, quietStart: null, quietEnd: null, weeklyMarketingLimit: 2 });
  });

  it('refuses a body that is not an object', () => {
    for (const body of [null, 'x', []]) expect(() => parseSendGuardInput(body)).toThrow(expect.objectContaining({ code: 'invalid_quiet_hours' }));
  });
});
