import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';

// The plan check has its own tests, in the route's.
vi.mock('@/lib/billing/entitlements', async (original) => ({ ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: async () => {} }));

import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { pointChats, type PointQuery } from './point';
import { AnalyticsInputError } from './queries';
import { parseRange } from './range';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const LABEL = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-11-13T10:30:00Z');
const week = parseRange({ preset: '7d' }, 'Asia/Kolkata', NOW);
const today = parseRange({ preset: 'today' }, 'Asia/Kolkata', NOW);
const quarter = parseRange({ from: '2026-01-01', to: '2026-06-30' }, 'Asia/Kolkata', NOW);
const squash = (s: string) => s.replace(/\s+/g, ' ');
const chat = (id: string) => ({ id, channel: 'whatsapp', status: 'open', name: '+919876543210', phone: '919876543210', at: new Date('2026-11-10T04:00:00Z') });

let calls: { sql: string; values: unknown[] }[] = [];
let found: unknown[] = [];
let membership: unknown[] = [];
const tx = {
  $queryRaw: async (sql: Prisma.Sql) => {
    calls.push({ sql: squash(sql.text), values: sql.values });
    return found;
  },
  $queryRawUnsafe: async () => membership,
} as never;
const point = (query: Partial<PointQuery> = {}, range = week, role: 'agent' | 'owner' = 'agent') =>
  pointChats(tx, { accountId: ACCOUNT, userId: USER, role }, range, { metric: 'new', group: 'day', key: '2026-11-10', ...query });

beforeEach(() => {
  calls = [];
  found = [chat('c1')];
  membership = [{ role: 'agent', mask_phone_numbers: false }];
});

describe('the chats behind a chart point', () => {
  it('lists only chats the Inbox shows this member, in this workspace, for every grouping and figure', async () => {
    const keys = {
      clock: '2026-11-10T09', day: '2026-11-10', week: '2026-11-09', month: '2026-11-01', hour: '09', weekday: '2',
      channel: 'webchat', member: USER, label: 'none',
    };
    for (const [group, key] of Object.entries(keys)) for (const metric of ['new', 'resolved', 'firstReply', 'failed']) {
      await point({ group, key, metric });
      const { sql, values } = calls.at(-1)!;
      expect(sql).toContain(`WHERE ${squash(conversationVisibleSql('c'))} ORDER BY`);
      const params = [...sql.matchAll(/account_id=\$(\d+)::uuid/g)].map((m) => Number(m[1]));
      expect(params.length).toBeGreaterThan(2);
      for (const n of params) expect(values[n - 1]).toBe(ACCOUNT);
      expect(values).toContain(key);
      expect(sql).not.toMatch(/content_text|last_message_text|email/);
    }
    // A member is credited as on the Team tab.
    await point({ group: 'member', key: USER, metric: 'firstReply' });
    expect(calls.at(-1)!.sql).toContain("CASE WHEN fr.replier_type='agent' THEN COALESCE(fr.replier_id");
  });

  it('keeps the filters of the chart, and refuses others', async () => {
    await point({ where: [{ group: 'label', keys: [USER] }, { group: 'member', keys: ['none'] }] });
    const { sql, values } = calls.at(-1)!;
    expect(sql).toMatch(/AND \(EXISTS \(SELECT 1 FROM conversation_label_links x WHERE .* AND x\.label_id::text IN \(\$\d+\)\)\)/);
    expect(values).toContain(USER);
    await expect(point({ where: [{ group: 'product', keys: ['x'] }] })).rejects.toThrow('Invalid filters');
    await expect(point({ where: 'channel' })).rejects.toThrow('Invalid filters');
  });

  it('masks names and phones for a masked member, and when the membership is missing', async () => {
    for (const rows of [[{ role: 'agent', mask_phone_numbers: true }], []]) {
      membership = rows;
      expect(JSON.stringify(await point())).not.toContain('9876543210');
    }
    membership = [{ role: 'agent', mask_phone_numbers: false }];
    expect((await point()).rows[0]).toEqual({ ...chat('c1'), at: '2026-11-10T04:00:00.000Z' });
  });

  it('returns 50 chats and says that more exist', async () => {
    found = Array.from({ length: 51 }, (_, i) => chat(`c${i}`));
    const page = await point();
    expect(page.rows).toHaveLength(50);
    expect(page.more).toBe(true);
    expect(calls[0].values.at(-1)).toBe(51);
    found = found.slice(0, 50);
    expect((await point()).more).toBe(false);
  });

  it("reads 'time' as the bucket the range is drawn in", async () => {
    await point({ group: 'time', key: '2026-11-13T09' }, today);
    expect(calls[0].values).toContain('hour');
    await point({ group: 'time', key: '2026-11-10' });
    expect(calls[1].values).toContain('day');
    await point({ group: 'time', key: '2026-03-02' }, quarter);
    expect(calls[2].values).toContain('week');
    // One day as a single point, as beside ad figures.
    await point({ group: 'time', key: '2026-11-13' }, today);
    expect(calls[3].values).toContain('day');
    await expect(point({ group: 'time', key: '2026-11' }, today)).rejects.toBeInstanceOf(AnalyticsInputError);
  });

  it('refuses an unknown figure or grouping, a key of the wrong form and a bad filter before any query', async () => {
    const bad: Partial<PointQuery>[] = [
      { metric: 'messages' }, { metric: 'toString' }, { group: 'product' }, { group: 'constructor' }, { group: '' }, { key: '' },
      { key: '2026-13-01' }, { key: '2026-11-10T09' }, { key: "2026-11-10' OR 1=1" }, { key: '2026-11-10\n' },
      { group: 'month', key: '2026-11-10' }, { group: 'hour', key: '24' }, { group: 'weekday', key: '0' },
      { group: 'channel', key: 'sms' }, { group: 'member', key: 'me' }, { group: 'label', key: `${LABEL}x` },
      { filters: { channel: 'sms' as never } }, { filters: { whatsappConfigId: 'x' } },
    ];
    for (const query of bad) await expect(point(query), JSON.stringify(query)).rejects.toBeInstanceOf(AnalyticsInputError);
    expect(calls).toEqual([]);
  });
});
