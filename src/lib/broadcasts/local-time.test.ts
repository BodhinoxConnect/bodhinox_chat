// The rules of a campaign with a time per person (backlog 92) that need no database; the rest is in local-time.integration.test.ts.
import { describe, expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';
import { notBefore, previewTimes, startOfChosenDay, type TimedCampaign } from './local-time';
import { campaignLocalTimeEnabled, quietHoursLeaveTime, sendTimeValid } from './local-time-flag';
import { zonedInstant } from './send-window';

const TEN = { mode: 'local' as const, start: 600, latest: 1200 };
const INDIA = 'Asia/Kolkata';

it('is on only for exactly "true"', () => {
  expect(campaignLocalTimeEnabled({ CAMPAIGN_LOCAL_TIME_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', '1', ' true', 'false']) expect(campaignLocalTimeEnabled({ CAMPAIGN_LOCAL_TIME_ENABLED: value })).toBe(false);
});

it('leaves at least an hour, and quiet hours must leave a moment in it', () => {
  expect([sendTimeValid({ start: 600, latest: 660 }), sendTimeValid({ start: 600, latest: 659 }), sendTimeValid({ start: 1200, latest: 600 })]).toEqual([true, false, false]);
  // Quiet 21:00 to 09:00, to 11:00, all of it, from noon, and a window that ends exactly at the latest time.
  expect([[1260, 540], [1260, 660], [540, 1260], [720, 480], [540, 1200], [540, 1199]].map(([a, b]) => quietHoursLeaveTime(TEN, a, b))).toEqual([true, true, false, true, false, true]);
});

describe('zonedInstant', () => {
  const at = (y: number, m: number, d: number, minutes: number, zone: string) => new Date(zonedInstant(y, m, d, minutes, zone)).toISOString().slice(0, 16);
  it('a skipped time is after the jump, east and west of UTC; a time that comes twice is one of them', () => {
    expect(at(2027, 3, 28, 90, 'Europe/London')).toBe('2027-03-28T01:30');
    expect(at(2027, 3, 14, 150, 'America/New_York')).toBe('2027-03-14T07:30');
    expect(at(2027, 4, 30, 30, 'Africa/Cairo')).toBe('2027-04-29T22:30');
    expect(['2027-10-31T00:30', '2027-10-31T01:30']).toContain(at(2027, 10, 31, 90, 'Europe/London'));
    expect(at(2027, 6, 1, 600, 'Asia/Kathmandu')).toBe('2027-06-01T04:15');
  });
});

describe('notBefore', () => {
  const t: TimedCampaign = { ...TEN, from: new Date('2027-06-01T00:00:00Z'), zone: INDIA };
  const check = (now: string, send_after: string | null, over: Partial<TimedCampaign> = {}, pending = true, zone_key = '4477') =>
    notBefore({ ...t, ...over }, { zone_key, send_after: send_after ? new Date(send_after) : null, pending }, new Date(now))?.toISOString().slice(0, 16) ?? null;
  it('never before their time, nor outside their hours, nor without a time', () => {
    expect(check('2027-06-01T09:00:00Z', '2027-06-01T09:00:00Z')).toBeNull();
    expect(check('2027-06-01T09:00:00Z', '2027-06-02T09:00:00Z')).toBe('2027-06-02T09:00');
    expect(check('2027-06-01T19:00:00Z', '2027-06-01T09:00:00Z')).toBe('2027-06-02T09:00');
    expect(check('2027-06-01T12:00:00Z', null)).toBe('2027-06-01T12:01');
    // No usable number: the workspace's hours.
    expect(check('2027-06-01T03:00:00Z', '2027-06-01T02:00:00Z', {}, true, '')).toBe('2027-06-01T04:30');
  });
  it('a failed person is tried again only in their hours; a best time stays theirs', () => {
    expect(check('2027-06-01T02:00:00Z', '2027-05-01T09:00:00Z', {}, false)).toBe('2027-06-01T09:00');
    expect(check('2027-06-01T12:00:00Z', null, {}, false)).toBeNull();
    // Their hour is 15:00 in London.
    expect(check('2027-06-01T12:00:00Z', '2027-05-01T14:00:00Z', { mode: 'best' }, false)).toBe('2027-06-01T14:00');
  });
});

describe('previewTimes', () => {
  const groups = [{ zone_key: '9198', n: 10 }, { zone_key: '4477', n: 3 }, { zone_key: '1212', n: 2 }, { zone_key: '', n: 1 }];
  it('counts unknown zones and people whose time is over that day', () => {
    expect(previewTimes(groups, TEN, new Date('2027-06-01T06:00:00Z'), INDIA)).toEqual({ unknownZone: 3, nextDay: 13, extraDays: 1, lastAt: '2027-06-02T04:30:00.000Z' });
    expect(previewTimes(groups, TEN, startOfChosenDay(new Date('2027-06-01T18:29:00Z'), INDIA, new Date('2027-05-01T00:00:00Z')), INDIA))
      .toEqual({ unknownZone: 3, nextDay: 0, extraDays: 0, lastAt: '2027-06-01T09:00:00.000Z' });
  });
  // 11:30 in India: only the hours up to 11:00 are over, so the last ones get it at 11:00 the next day.
  it('for best times: no count of the next day, and the last possible time as the limit', () => {
    expect(previewTimes(groups, { ...TEN, mode: 'best' }, new Date('2027-06-01T06:00:00Z'), INDIA)).toEqual({ unknownZone: 3, nextDay: null, extraDays: 1, lastAt: '2027-06-02T05:30:00.000Z' });
  });
});

it('the new columns are in the inventory and the migrations are recorded', () => {
  const columns = (table: string) => (inventory.tables as unknown as Record<string, { name: string }[]>)[table].map((c) => c.name);
  expect(columns('broadcasts')).toEqual(expect.arrayContaining(['send_time_mode', 'local_start', 'local_latest', 'header_media_url']));
  expect(columns('broadcast_recipients')).toContain('send_after');
  expect(Object.keys(checksums).filter((name) => name.startsWith('20270411041'))).toHaveLength(7);
});
