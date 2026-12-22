import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@prisma/client';

import { emptyRow } from '../insights';
import { AnalyticsInputError } from '../queries';
import { parseRange } from '../range';
import { chatsSource } from './chats';
import type { SourceQuery } from './source';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const NUMBER = '33333333-3333-4333-8333-333333333333';
const range = parseRange({ preset: '7d' }, 'Asia/Kolkata', new Date('2026-11-13T10:30:00Z'));
const calls: { sql: string; values: unknown[] }[] = [];
let answer: unknown[] = [];
const tx = {
  $queryRaw: async (sql: Prisma.Sql) => {
    calls.push({ sql: sql.text.replace(/\s+/g, ' '), values: sql.values });
    return answer;
  },
} as never;
const run = (query: Partial<SourceQuery> = {}) => chatsSource.run({
  tx, accountId: ACCOUNT, role: 'viewer', range, filters: {}, group: 'day', split: null, where: [], measures: ['chats.new'], ...query,
});

beforeEach(() => {
  calls.length = 0;
  answer = [{ rows: [], totals: [] }];
});

describe('chats source', () => {
  it('names the workspace in every table, binds the range and reads no customer data', async () => {
    for (const group of ['clock', 'day', 'week', 'month', 'hour', 'weekday', 'channel', 'member', 'label'] as const) {
      await run({ group });
      const { sql, values } = calls.at(-1)!;
      const params = [...sql.matchAll(/account_id=\$(\d+)::uuid/g)].map((m) => Number(m[1]));
      expect(params.length).toBeGreaterThan(2);
      for (const n of params) expect(values[n - 1]).toBe(ACCOUNT);
      expect(values).toEqual(expect.arrayContaining([range.from.toISOString(), range.to.toISOString()]));
      expect(sql).not.toMatch(/content_text|last_message_text|phone|email|contacts/);
      // The largest groups only, but never a cut series.
      expect(sql.includes('r.place <= $')).toBe(!['clock', 'day', 'week', 'month'].includes(group));
    }
  });

  it('takes the figures and the whole-period totals from the shared engine', async () => {
    answer = [{
      rows: [{ ...emptyRow('2026-11-10'), newC: 3, frtMedian: 60, part: null, name: null }],
      totals: [{ ...emptyRow('all'), newC: 9, frtMedian: 45, resMedian: 7 }],
    }];
    const result = await run({ measures: ['chats.new', 'chats.firstReply', 'chats.resolution'] });
    expect(result.rows).toEqual([{ key: '2026-11-10', values: { 'chats.new': 3, 'chats.firstReply': 60, 'chats.resolution': null } }]);
    expect(result.totals).toEqual({ 'chats.new': 9, 'chats.firstReply': 45, 'chats.resolution': 7 });
    expect(calls).toHaveLength(1);
    expect(calls[0].values).toEqual(expect.arrayContaining(['new', 'frt', 'res']));
    expect(calls[0].values).not.toContain('msg');
  });

  it('maps every figure to its column', async () => {
    answer = [{ rows: [], totals: [{ ...emptyRow('all'), newC: 1, resolved: 2, msgs: 3, failed: 4, frtMedian: 5, resMedian: 6 }] }];
    const measures = ['chats.new', 'chats.resolved', 'chats.messages', 'chats.failed', 'chats.firstReply', 'chats.resolution'] as const;
    expect(Object.values((await run({ measures: [...measures] })).totals)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('names members and labels, and credits members as the Team tab does', async () => {
    answer = [{ rows: [{ ...emptyRow(MEMBER), part: null, name: 'Asha' }, { ...emptyRow('none'), part: null, name: null }], totals: [] }];
    expect((await run({ group: 'member' })).rows.map((r) => [r.key, r.name])).toEqual([[MEMBER, 'Asha'], ['none', undefined]]);
    expect(calls[0].sql).toContain('FROM profiles p');
    expect(calls[0].sql).toContain("CASE WHEN fr.replier_type='agent' THEN COALESCE(fr.replier_id");
    await run({ group: 'label' });
    expect(calls[1].sql).toContain('FROM conversation_labels cl');
    // Labels repeat a chat, so the totals come from the facts without the label join.
    expect(calls[1].sql.match(/JOIN conversation_label_links/g)).toHaveLength(1);
  });

  it('splits by channel, website chat included, and applies the filters', async () => {
    answer = [{ rows: [{ ...emptyRow('2026-11-10'), newC: 2, part: 'webchat', name: null }], totals: [] }];
    const result = await run({ split: 'channel', filters: { channel: 'whatsapp', whatsappConfigId: NUMBER } });
    expect(result.rows).toEqual([{ key: '2026-11-10', part: 'webchat', values: { 'chats.new': 2 } }]);
    expect(calls[0].sql).toContain('f.channel AS part');
    expect(calls[0].sql).toContain('AND f.channel=$');
    expect(calls[0].values).toEqual(expect.arrayContaining(['whatsapp', NUMBER]));
  });

  it('answers zeros and nulls for an empty period', async () => {
    expect(await run({ measures: ['chats.new', 'chats.firstReply'] })).toEqual({ rows: [], totals: { 'chats.new': 0, 'chats.firstReply': null } });
  });

  it('refuses what chats do not have', async () => {
    await expect(run({ group: 'product' })).rejects.toBeInstanceOf(AnalyticsInputError);
    await expect(run({ split: 'label' })).rejects.toBeInstanceOf(AnalyticsInputError);
    await expect(run({ measures: ['sales.revenue'] })).rejects.toBeInstanceOf(AnalyticsInputError);
    await expect(run({ filters: { whatsappConfigId: "x' OR 1=1" } })).rejects.toBeInstanceOf(AnalyticsInputError);
    expect(calls).toEqual([]);
  });
});
