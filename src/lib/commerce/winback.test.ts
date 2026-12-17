import { describe, expect, it } from 'vitest';
import { StoreError } from './store-settings';
import { parseWinbackSettings, winbackDue } from './winback';
import { winbackRemindersEnabled } from './winback-config';

describe('win-back switch', () => {
  it('is on only for exactly "true"', () => {
    for (const value of [undefined, '', 'TRUE', '1', ' true']) expect(winbackRemindersEnabled({ WINBACK_REMINDERS_ENABLED: value })).toBe(false);
    expect(winbackRemindersEnabled({ WINBACK_REMINDERS_ENABLED: 'true' })).toBe(true);
  });
});

describe('winbackDue', () => {
  it.each([
    ['Asia/Kolkata', '2026-11-02T04:29:00Z', null], // 09:59
    ['Asia/Kolkata', '2026-11-02T04:30:00Z', { localDay: '2026-11-02' }], // 10:00
    ['Asia/Kolkata', '2026-11-02T14:29:00Z', { localDay: '2026-11-02' }], // 19:59
    ['Asia/Kolkata', '2026-11-02T14:30:00Z', null], // 20:00
    ['Pacific/Auckland', '2026-11-01T22:00:00Z', { localDay: '2026-11-02' }], // already the next day there
    ['America/Los_Angeles', '2026-11-03T01:00:00Z', { localDay: '2026-11-02' }], // still the day before there
  ])('%s at %s', (zone, at, expected) => {
    expect(winbackDue(zone, new Date(at))).toEqual(expected);
  });
});

describe('parseWinbackSettings', () => {
  const body = { enabled: true, after_days: 60, template: { name: ' wb ', language: 'en' }, coupon: { percent_bps: 1000, hours: 72 }, external_reorder_after_days: 30 };
  const problem = (value: unknown) => {
    try {
      parseWinbackSettings(value);
    } catch (error) {
      if (error instanceof StoreError) return (error as unknown as { data?: { field?: string }; details?: { field?: string } });
    }
    throw new Error('accepted');
  };

  it('accepts every limit and trims the template', () => {
    expect(parseWinbackSettings(body)).toEqual({ ...body, template: { name: 'wb', language: 'en' } });
    for (const [after_days, percent_bps, hours, days] of [[14, 100, 24, 1], [365, 10000, 720, 365]])
      expect(parseWinbackSettings({ ...body, after_days, coupon: { percent_bps, hours }, external_reorder_after_days: days }))
        .toMatchObject({ after_days, coupon: { percent_bps, hours }, external_reorder_after_days: days });
    expect(parseWinbackSettings({ enabled: false, after_days: 60, template: null, coupon: null, external_reorder_after_days: null }))
      .toEqual({ enabled: false, after_days: 60, template: null, coupon: null, external_reorder_after_days: null });
  });

  it.each([
    ['enabled', { enabled: 'yes' }],
    ['after_days', { after_days: 13 }], ['after_days', { after_days: 366 }], ['after_days', { after_days: 60.5 }], ['after_days', { after_days: '60' }],
    ['template', { template: null }], ['template', { template: 'wb' }],
    ['template.name', { template: { name: ' ', language: 'en' } }], ['template.language', { template: { name: 'wb' } }],
    ['coupon', { coupon: 'ten' }], ['coupon.percent_bps', { coupon: { hours: 72 } }], ['coupon.percent_bps', { coupon: { percent_bps: 10001, hours: 72 } }],
    ['coupon.hours', { coupon: { percent_bps: 1000 } }], ['coupon.hours', { coupon: { percent_bps: 1000, hours: 23 } }],
    ['external_reorder_after_days', { external_reorder_after_days: 0 }], ['external_reorder_after_days', { external_reorder_after_days: 366 }],
  ])('names the bad field %s', (field, patch) => {
    expect(JSON.stringify(problem({ ...body, ...patch }))).toContain(`"${field}"`);
  });
});
