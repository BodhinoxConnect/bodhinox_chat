import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';

import { parseRange } from '@/lib/analytics/range';
import { aiSource } from './ai';
import { bookingsSource } from './bookings';
import { callsSource } from './calls';
import { MEASURE_IDS, MEASURES, SOURCES, type SourceId } from './catalogue';
import { contactsSource } from './contacts';
import { dealsSource } from './deals';
import { flowsSource } from './flows';
import type { ExploreSource, SourceQuery } from './source';
import { webchatSource } from './webchat';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const calls: { text: string; values: unknown[] }[] = [];
let respond: (text: string) => unknown[] = () => [];
const tx = {
  $queryRaw: async (sql: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) => {
    const text = Array.isArray(sql) ? (sql as TemplateStringsArray).join('?') : (sql as Prisma.Sql).text;
    calls.push({ text, values: Array.isArray(sql) ? values : (sql as Prisma.Sql).values });
    return respond(text);
  },
} as never;
const week = parseRange({ preset: '7d' }, 'Asia/Kolkata', new Date('2026-11-13T10:30:00Z'));
const squash = (s: string) => s.replace(/\s+/g, ' ');
const last = () => calls[calls.length - 1];
const SOURCE: Partial<Record<SourceId, ExploreSource>> = {
  contacts: contactsSource, deals: dealsSource, calls: callsSource, bookings: bookingsSource,
  webchat: webchatSource, flows: flowsSource, ai: aiSource,
};
const ids = Object.keys(SOURCE) as SourceId[];
const measuresOf = (id: SourceId) => MEASURE_IDS.filter((m) => MEASURES[m].source === id);
const run = (id: SourceId, over: Partial<SourceQuery> = {}) => SOURCE[id]!.run({
  tx, accountId: ACCOUNT, role: 'admin', range: week, filters: {} as never, group: 'day', split: null, where: [], measures: measuresOf(id), ...over,
});

describe('filters', () => {
  it('bind every key, for every grouping of every source', async () => {
    for (const id of ids) for (const group of SOURCES[id].groups) {
      if (group === 'time') continue;
      await run(id, { where: [{ group, keys: ['none', 'secret-key'] }] });
      const { text, values } = last();
      expect(text, `${id} ${group}`).not.toContain('secret-key');
      expect(values, `${id} ${group}`).toContain('secret-key');
    }
  });

  it('look for one of the tags without joining them, so nobody counts twice', async () => {
    await run('contacts', { where: [{ group: 'tag', keys: ['t1'] }] });
    expect(squash(last().text)).toMatch(/AND \(EXISTS \(SELECT 1 FROM contact_tags x .* AND x\.tag_id::text IN \(\$\d+\)\)\)/);
  });
});

beforeEach(() => {
  calls.length = 0;
  respond = () => [];
});

/** Every account_id placeholder carries this workspace, and no message text or contact detail is read. */
function expectScoped(text: string, values: unknown[]) {
  const sql = squash(text);
  const params = [...sql.matchAll(/account_id=\$(\d+)::uuid/g)].map((m) => Number(m[1]));
  expect(params.length).toBeGreaterThan(0);
  for (const n of params) expect(values[n - 1]).toBe(ACCOUNT);
  expect(sql).not.toMatch(/content_text|customer_text|reply_text|c\.name|c\.phone|c\.email/);
}

describe('small custom chart sources', () => {
  it('scopes every grouping and split to the workspace, with bound range values', async () => {
    for (const id of ids) {
      const groups = SOURCES[id].groups.map((g) => (g === 'time' ? 'clock' : g)) as SourceQuery['group'][];
      for (const group of groups) {
        for (const split of [null, ...SOURCES[id].splits.filter((s) => s !== group)]) {
          await run(id, { group, split });
          const { text, values } = last();
          expectScoped(text, values);
          expect(values).toContain(id === 'bookings' ? week.startDay : week.from.toISOString());
          expect(values).toContain(id === 'bookings' ? week.endDay : week.to.toISOString());
        }
      }
    }
  });

  it('refuses a grouping it does not know', async () => {
    for (const id of ids) await expect(run(id, { group: 'product' })).rejects.toThrow('Unknown');
  });

  it('gives no rows and zero totals without data', async () => {
    for (const id of ids) {
      const result = await run(id);
      expect(result.rows).toEqual([]);
      expect(Object.values(result.totals)).toEqual(measuresOf(id).map(() => 0));
    }
  });

  it('maps parts, names and database totals', async () => {
    respond = () => [
      { key: 'f1', name: 'Welcome', part: 'completed', total: false, m0: 3 },
      { key: null, name: null, part: null, total: true, m0: 5 },
    ];
    expect(await run('flows', { group: 'flow', split: 'runStatus' })).toEqual({
      rows: [{ key: 'f1', name: 'Welcome', part: 'completed', values: { 'flows.runs': 3 } }],
      totals: { 'flows.runs': 5 },
    });
    expect(squash(last().text)).toContain('ORDER BY pos LIMIT');
    await run('flows');
    expect(squash(last().text)).not.toContain('LIMIT');
  });

  it('reports one deal currency in its minor unit', async () => {
    respond = (text) => text.includes('default_currency')
      ? [{ code: 'USD', preferred: 'KWD' }, { code: 'KWD', preferred: 'KWD' }, { code: 'x', preferred: 'KWD' }]
      : [{ key: null, name: null, part: null, total: true, m0: 2, m1: BigInt(1250) }];
    const result = await run('deals');
    expect(result).toMatchObject({ currency: 'KWD', otherCurrencies: true, totals: { 'deals.created': 2, 'deals.value': 12500 } });
    expect(last().values).toContain('KWD');
    calls.length = 0;
    expect(await run('deals', { measures: ['deals.created'] })).toMatchObject({ currency: null, otherCurrencies: false });
    expect(calls).toHaveLength(1);
  });

  it('keeps each screen\'s own rules', async () => {
    await run('calls', { group: 'callStatus' });
    expect(last().text).toContain('member_channel_scopes');
    await run('webchat', { group: 'utmSource' });
    expect(last().text).toContain('member_channel_scopes');
    expect(last().text).toContain('s.became_lead');
    expect(last().text).not.toContain('lead_at');
    // The AI tab counts the messages the AI sent; outcomes come from its own log.
    await run('ai');
    expect(last().text).toContain('x.ai_generated');
    await run('ai', { split: 'aiOutcome' });
    expect(last().text).toContain('ai_reply_events');
    await run('bookings');
    expect(last().text).not.toContain("'cancelled'");
    await run('bookings', { group: 'bookingStatus' });
    expect(last().text).toContain("'cancelled'");
    await run('contacts', { group: 'tag' });
    expect(last().text).toContain('t.archived_at IS NULL');
  });

  it('is unavailable while calling or website chat is off', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect(callsSource.available!({ tx, accountId: ACCOUNT })).toBe(false);
    expect(webchatSource.available!({ tx, accountId: ACCOUNT })).toBe(false);
    vi.unstubAllEnvs();
  });
});
