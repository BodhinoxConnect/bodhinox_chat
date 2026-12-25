// v1.3-d: when a summary is due, the period it covers, its text, and nothing at all with the switch off.
// Real counts, dedupe and RLS: failure-summary.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ worker: vi.fn(), withTenant: vi.fn() }));
vi.mock('@/lib/db/prisma', async (original) => ({ ...(await original<typeof import('@/lib/db/prisma')>()), getWorkerPrisma: h.worker }));
vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: h.withTenant }));

import { isNotificationLink } from '@/lib/inbox/notify';
import {
  describeFailureSummary, FailureSummaryError, failureSummaryEnabled, parseFailureSummaryInput,
  resetFailureSummaryScheduleForTests, runFailureSummary, scheduleFailureSummaries, summaryDue, summaryWindow, type FailedItem,
} from './failure-summary';

const ID = '11111111-1111-4111-8111-111111111111';
const item = (over: Partial<FailedItem> = {}): FailedItem => ({ kind: 'flow', id: ID, name: 'Welcome', failures: 1, ...over });
const describeItems = (items: FailedItem[], over = {}) => describeFailureSummary({ cadence: 'daily', items, handedOver: 0, retried: 0, ...over })!;

beforeEach(() => { vi.clearAllMocks(); resetFailureSummaryScheduleForTests(); });
afterEach(() => vi.unstubAllEnvs());

it('is on only for exactly "true"', () => {
  for (const value of [undefined, '', '1', 'TRUE', 'true ']) expect(failureSummaryEnabled({ AUTOMATION_FAILURE_SUMMARY_ENABLED: value })).toBe(false);
  expect(failureSummaryEnabled({ AUTOMATION_FAILURE_SUMMARY_ENABLED: 'true' })).toBe(true);
});

describe('summaryDue', () => {
  // 2027-03-01 is a Monday.
  it('is due from 09:00 local', () => {
    expect(summaryDue('daily', 'Asia/Kolkata', new Date('2027-03-02T03:29:59Z'))).toBeNull();
    expect(summaryDue('daily', 'Asia/Kolkata', new Date('2027-03-02T03:30:00Z'))).toEqual({ localDay: '2027-03-02' });
    expect(summaryDue('daily', 'Asia/Kolkata', new Date('2027-03-02T18:29:00Z'))).toEqual({ localDay: '2027-03-02' });
  });

  it('is due weekly on Monday only, and never when off or unknown', () => {
    expect(summaryDue('weekly', 'UTC', new Date('2027-03-01T10:00:00Z'))).toEqual({ localDay: '2027-03-01' });
    expect(summaryDue('weekly', 'UTC', new Date('2027-03-02T10:00:00Z'))).toBeNull();
    for (const cadence of ['off', 'hourly', '']) expect(summaryDue(cadence, 'UTC', new Date('2027-03-01T10:00:00Z'))).toBeNull();
  });

  it('uses India time when the zone is missing or invalid, and each zone’s own day', () => {
    const now = new Date('2027-03-01T22:30:00Z');
    expect(summaryDue('daily', null, new Date('2027-03-02T03:30:00Z'))).toEqual({ localDay: '2027-03-02' });
    expect(summaryDue('daily', 'Not/AZone', new Date('2027-03-02T03:29:00Z'))).toBeNull();
    expect(summaryDue('daily', 'Pacific/Auckland', now)).toEqual({ localDay: '2027-03-02' });
    expect(summaryDue('daily', 'America/New_York', now)).toEqual({ localDay: '2027-03-01' });
  });
});

describe('summaryWindow', () => {
  const iso = (window: { from: Date; to: Date }) => [window.from.toISOString(), window.to.toISOString()];
  it('runs from 09:00 to 09:00 local', () => {
    expect(iso(summaryWindow('daily', '2027-03-02', 'Asia/Kolkata'))).toEqual(['2027-03-01T03:30:00.000Z', '2027-03-02T03:30:00.000Z']);
    expect(iso(summaryWindow('weekly', '2027-03-01', 'UTC'))).toEqual(['2027-02-22T09:00:00.000Z', '2027-03-01T09:00:00.000Z']);
  });

  it('follows a daylight-saving change, so two periods never overlap or leave a gap', () => {
    // New York moves its clocks on 2027-03-14.
    const [before, day, after] = ['2027-03-13', '2027-03-14', '2027-03-15'].map((d) => summaryWindow('daily', d, 'America/New_York'));
    expect(iso(day)).toEqual(['2027-03-13T14:00:00.000Z', '2027-03-14T13:00:00.000Z']);
    expect(before.to).toEqual(day.from);
    expect(day.to).toEqual(after.from);
  });

  it('counts back in whole days when 09:00 did not exist on the first day', () => {
    // Samoa skipped 2011-12-30 entirely.
    expect(iso(summaryWindow('daily', '2011-12-31', 'Pacific/Apia'))).toEqual(['2011-12-29T19:00:00.000Z', '2011-12-30T19:00:00.000Z']);
  });
});

describe('describeFailureSummary', () => {
  it('says nothing when nothing failed', () => {
    expect(describeFailureSummary({ cadence: 'daily', items: [], handedOver: 0, retried: 3 })).toBeNull();
  });

  it('leaves out zero parts and uses the singular', () => {
    expect(describeItems([item()])).toEqual({
      title: '1 automation failure in the last day', body: 'Flows: 1 failed run. Most failures: "Welcome" (1).', link: `/flows/${ID}/runs?status=failed`,
    });
    expect(describeItems([item({ kind: 'sequence', name: 'Drip', channel: 'instagram', failures: 2 })])).toEqual({
      title: '2 automation failures in the last day', body: 'Sequences: 2 failed steps. Most failures: "Drip" (2).', link: `/instagram/sequences/${ID}`,
    });
  });

  it('adds every part and links to the worst item', () => {
    const text = describeItems([item({ failures: 3 }), item({ kind: 'automation', name: 'Refund', channel: 'instagram', failures: 5 }),
      item({ kind: 'sequence', name: 'Drip', channel: 'whatsapp' })], { cadence: 'weekly', handedOver: 2, retried: 1 });
    expect(text.title).toBe('9 automation failures in the last week');
    expect(text.body).toBe('Flows: 3 failed runs (2 chats handed to your team). Automations: 5 failed runs. Sequences: 1 failed step. '
      + '1 flow run was retried. Most failures: "Refund" (5), "Welcome" (3), "Drip" (1).');
    expect(text.link).toBe(`/instagram/automations/${ID}/logs?status=failed`);
  });

  it('names at most five, by count then name, trimmed, with a fallback', () => {
    const { title, body, link } = describeItems([
      item({ name: 'Zeta', failures: 2 }), item({ name: 'Alpha', failures: 2 }), item({ name: 'x'.repeat(300), failures: 9 }),
      item({ name: '  ', failures: 8 }), item({ kind: 'automation', name: null, failures: 7 }), item({ name: 'Last', failures: 1 }),
    ], { handedOver: 1e6, retried: 1e6 });
    expect(body).toContain(`Most failures: "${'x'.repeat(60)}" (9), "A flow" (8), "An automation" (7), "Alpha" (2), "Zeta" (2).`);
    expect(body).not.toContain('Last');
    expect(title.length).toBeLessThanOrEqual(200);
    expect(body.length).toBeLessThanOrEqual(1000);
    expect(isNotificationLink(link)).toBe(true);
  });

  it('builds links the notification accepts', () => {
    for (const kind of ['flow', 'automation', 'sequence'] as const)
      for (const channel of ['whatsapp', 'instagram', null]) expect(isNotificationLink(describeItems([item({ kind, channel })]).link)).toBe(true);
  });
});

it('accepts only { cadence } with a known value', () => {
  for (const cadence of ['off', 'daily', 'weekly']) expect(parseFailureSummaryInput({ cadence })).toBe(cadence);
  for (const body of [null, undefined, 'daily', [], ['daily'], {}, { cadence: 'hourly' }, { cadence: ['daily'] }, { cadence: 'daily', extra: 1 }])
    expect(() => parseFailureSummaryInput(body)).toThrow(FailureSummaryError);
});

it('does nothing at all with the switch off', async () => {
  vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', '');
  expect(await scheduleFailureSummaries(Date.now(), true)).toBe(0);
  expect(await runFailureSummary(ID)).toEqual({ sent: false });
  expect(h.worker).not.toHaveBeenCalled();
  expect(h.withTenant).not.toHaveBeenCalled();
});
