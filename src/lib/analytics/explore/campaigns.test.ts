import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@prisma/client';

import { campaignFunnel } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import { campaignsSource } from './campaigns';
import { MAX_ROWS, SOURCES, type MeasureId } from './catalogue';
import type { SourceQuery } from './source';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const week = parseRange({ preset: '7d' }, 'Asia/Kolkata', new Date('2026-11-13T10:30:00Z'));
const calls: { text: string; values: unknown[] }[] = [];
let rows: unknown[] = [];
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const tx = {
  $queryRaw: async (sql: Prisma.Sql) => {
    calls.push({ text: squash(sql.text), values: sql.values });
    return rows;
  },
} as never;
const last = () => calls[calls.length - 1];
const run = (measures: MeasureId[], group: SourceQuery['group'] = 'day', split: SourceQuery['split'] = null) =>
  campaignsSource.run({ tx, accountId: ACCOUNT, role: 'viewer', range: week, filters: {}, group, split, where: [], measures });
const row = (over: object) => ({ key: null, total: false, name: null, sent: 0, delivered: 0, read: 0, replied: 0, failed: 0, ...over });

beforeEach(() => { calls.length = 0; rows = [row({ total: true })]; });

describe('campaigns source', () => {
  it('scopes every table to the workspace, binds the period and reads nothing personal', async () => {
    await run(['campaigns.replied']);
    const { text, values } = last();
    const params = [...text.matchAll(/account_id=\$(\d+)::uuid/g)].map((m) => Number(m[1]));
    // The number, the campaigns, whether the member has a channel list, the two looks at the chats of an
    // Instagram campaign, both reads of the recipients and the conversations; messages join on the conversation's account.
    expect(params).toHaveLength(8);
    for (const n of params) expect(values[n - 1]).toBe(ACCOUNT);
    expect(text).toContain('m.account_id=c.account_id');
    expect(values.filter((v) => v === week.from.toISOString())).toHaveLength(2);
    expect(values.filter((v) => v === week.to.toISOString())).toHaveLength(2);
    expect(text).not.toMatch(/content_text|message_text|phone|email|error_message/);
  });

  it('means the same by each step and by a reply as the campaign funnel', async () => {
    await run(['campaigns.replied']);
    const ours = last().text;
    rows = [{ funnel: {} }];
    await campaignFunnel(tx, ACCOUNT, { range: week });
    const theirs = last().text;
    const plain = (s: string) => s.replace(/\$\d+/g, '?');
    const reply = (s: string) => plain(/b\.channel='whatsapp' AND r\.contact_id IS NOT NULL AND COALESCE.*? AS replied/.exec(s)![0]);
    const number = (s: string) => plain(/dn AS \(.*?::uuid\)/.exec(s)![0]);
    expect(reply(ours)).toBe(reply(theirs));
    expect(number(ours)).toBe(number(theirs));
    for (const step of ['sent', 'delivered', 'read', 'replied', 'failed']) {
      const rule = new RegExp(`'${step}', count\\(\\*\\) FILTER \\(WHERE (.*?)\\)(?:, '|\\) AS counts)`).exec(theirs)![1];
      expect(ours).toContain(`FILTER (WHERE ${rule}))::int AS ${step}`);
    }
  });

  it('counts a message that never went out on the day it was queued', async () => {
    await run(['campaigns.failed']);
    expect(last().text).toContain('r.sent_at IS NULL AND r.status IN');
    expect(last().text).toContain('r.created_at AS at');
  });

  it('looks for replies only when asked', async () => {
    await run(['campaigns.sent', 'campaigns.readRate']);
    expect(last().text).not.toContain('JOIN messages');
  });

  it('knows every grouping of the catalogue and refuses others', async () => {
    for (const group of [...SOURCES.campaigns.groups.filter((g) => g !== 'time'), 'clock'] as SourceQuery['group'][]) {
      await run(['campaigns.sent'], group);
      expect(last().text).toContain('GROUPING SETS ((key), ())');
      expect(last().values.includes('Asia/Kolkata')).toBe(group !== 'campaign');
      expect(last().text.includes('LIMIT $')).toBe(group === 'campaign');
    }
    await expect(run(['campaigns.sent'], 'tag')).rejects.toThrow('cannot be grouped');
    await expect(run(['campaigns.sent'], 'day', 'campaign')).rejects.toThrow('split');
    await expect(run(['chats.new'])).rejects.toThrow('Not a campaign figure');
  });

  it('names campaigns, ranks them by the first figure and keeps the total', async () => {
    rows = [
      row({ total: true, sent: 30, delivered: 24, read: 8 }),
      row({ key: 'b1', name: 'Diwali', sent: 20, delivered: 0 }),
      row({ key: 'b2', name: 'New year', sent: 10, delivered: 3, read: 2 }),
    ];
    const r = await run(['campaigns.readRate', 'campaigns.sent'], 'campaign');
    expect(last().text).toContain('ORDER BY g.total DESC, g.read::numeric / nullif(g.delivered, 0) DESC NULLS LAST, g.key LIMIT $');
    expect(last().values.at(-1)).toBe(MAX_ROWS + 2);
    // The rate of the period is of all messages, not the average of the campaigns.
    expect(r).toEqual({
      rows: [
        { key: 'b1', name: 'Diwali', values: { 'campaigns.readRate': null, 'campaigns.sent': 20 } },
        { key: 'b2', name: 'New year', values: { 'campaigns.readRate': 66.7, 'campaigns.sent': 10 } },
      ],
      totals: { 'campaigns.readRate': 33.3, 'campaigns.sent': 30 },
    });
  });

  it('answers an empty period with zeros and no rate', async () => {
    expect(await run(['campaigns.sent', 'campaigns.readRate'])).toEqual({ rows: [], totals: { 'campaigns.sent': 0, 'campaigns.readRate': null } });
  });
});
