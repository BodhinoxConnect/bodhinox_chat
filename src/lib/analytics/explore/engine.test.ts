import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AnalyticsInputError } from '../queries';
import { parseRange } from '../range';
import type { MeasureId, SourceId } from './catalogue';
import type { SourceQuery, SourceResult } from './source';
import type { ExploreQuery } from './types';

type Run = SourceQuery & { source: SourceId };
const h = vi.hoisted(() => ({
  runs: [] as unknown[],
  answer: (() => ({ rows: [], totals: {} })) as (run: never) => unknown,
  available: {} as Record<string, () => boolean>,
  features: {} as Record<string, boolean>,
  planReads: 0,
  outlook: [] as unknown[][],
}));
vi.mock('./sources', () => ({
  EXPLORE_SOURCES: Object.fromEntries(['chats', 'sales', 'ads', 'campaigns', 'contacts', 'deals', 'calls', 'bookings', 'webchat', 'flows', 'ai'].map((source) => [source, {
    get available() { return h.available[source]; },
    run: async (query: SourceQuery) => {
      const run = { source, ...query };
      h.runs.push(run);
      return h.answer(run as never);
    },
  }])),
}));
vi.mock('./outlook', () => ({ outlookOf: (...args: unknown[]) => { h.outlook.push(args); return { band: [], odd: [], next: [] }; } }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()),
  getEntitlements: async () => { h.planReads++; return { features: h.features }; },
}));

import { parseQueries, runExplore } from './engine';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NUMBER = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-11-13T10:30:00Z');
const week = parseRange({ preset: '7d' }, 'Asia/Kolkata', NOW);
const today = parseRange({ preset: 'today' }, 'Asia/Kolkata', NOW);
const custom = (from: string, to: string) => parseRange({ from, to }, 'UTC', NOW);

const statements: string[] = [];
const tx = {
  $executeRaw: async (sql: TemplateStringsArray) => { statements.push(sql.join('?')); return 0; },
  $queryRaw: async (sql: TemplateStringsArray) => { statements.push(sql.join('?')); return []; },
} as never;
const runs = () => h.runs as Run[];
const reply = (fn: (run: Run) => SourceResult) => { h.answer = fn as never; };
const card = (patch: Partial<ExploreQuery> = {}): ExploreQuery =>
  ({ id: 'a', measures: ['chats.new'], group: 'time', split: null, channel: null, where: [], outlook: false, ...patch });
const run = (queries: ExploreQuery[], range = week, options = {}, role: 'viewer' | 'agent' | 'admin' = 'admin') =>
  runExplore({ tx, accountId: ACCOUNT, role, range, filters: { whatsappConfigId: NUMBER } }, queries, options);

beforeEach(() => {
  h.runs = [];
  h.outlook = [];
  h.available = {};
  h.features = { advanced_reports: true, web_chat: true };
  h.planReads = 0;
  statements.length = 0;
  reply(() => ({ rows: [], totals: {} }));
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('parseQueries', () => {
  const parse = (...cards: unknown[]) => parseQueries(JSON.stringify(cards));

  it('returns only the known fields', () => {
    expect(parse({ ...card(), table: 'messages' })).toEqual([card()]);
    expect(parse(card({ group: 'day', outlook: true }))[0].outlook).toBe(true);
    expect(parse(card({ split: 'channel', channel: 'instagram' }))[0]).toMatchObject({ split: 'channel', channel: 'instagram' });
  });

  it.each<[string, string | null]>([
    ['nothing', null], ['empty', ''], ['broken JSON', '[{'], ['not a list', '{}'], ['no cards', '[]'], ['null card', '[null]'],
    ['too long', JSON.stringify([card()]) + ' '.repeat(9000)],
    ['too many cards', JSON.stringify(Array.from({ length: 7 }, (_, i) => card({ id: `c${i}` })))],
  ])('refuses %s', (_, raw) => {
    expect(() => parseQueries(raw)).toThrow(AnalyticsInputError);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing id', { id: undefined }], ['an odd id', { id: 'a b' }], ['a long id', { id: 'x'.repeat(41) }],
    ['no figures', { measures: [] }], ['an unknown figure', { measures: ['chats.secret'] }], ['an inherited name', { measures: ['toString'] }],
    ['the same figure twice', { measures: ['chats.new', 'chats.new'] }],
    ['four figures', { measures: ['chats.new', 'chats.resolved', 'chats.messages', 'chats.failed'] }],
    ['an unknown grouping', { group: 'account_id' }], ['a grouping of another source', { group: 'product' }],
    ['a grouping not every figure has', { measures: ['chats.new', 'ads.spend'], group: 'hour' }],
    ['a split like the grouping', { group: 'channel', split: 'channel' }], ['a split of two figures', { measures: ['chats.new', 'chats.failed'], split: 'channel' }],
    ['a split of a median', { measures: ['chats.firstReply'], split: 'channel' }], ['an unknown channel', { channel: 'sms' }],
    ['an odd outlook', { outlook: 'yes' }], ['an outlook of a median', { measures: ['chats.firstReply'], outlook: true }],
    ['an outlook by week', { group: 'week', outlook: true }], ['an outlook with a split', { split: 'channel', outlook: true }],
  ])('refuses %s, without repeating it', (_, patch) => {
    const raw = JSON.stringify([{ ...card(), ...patch }]);
    expect(() => parseQueries(raw)).toThrow(AnalyticsInputError);
    try { parseQueries(raw); } catch (error) { expect((error as Error).message).toMatch(/^Invalid [a-z ]+$/); }
  });

  it('keeps filters, and refuses what a figure cannot be filtered by', () => {
    const where = [{ group: 'channel' as const, keys: ['whatsapp', 'webchat'] }, { group: 'label' as const, keys: ['none'] }];
    expect(parse(card({ where }))[0].where).toEqual(where);
    expect(parse({ ...card(), where: undefined })[0].where).toEqual([]);
    const id = '22222222-2222-4222-8222-222222222222';
    const refused: [Record<string, unknown>, unknown][] = [
      [{}, 'channel'], [{}, [null]], [{}, [{ group: 'time', keys: ['2026-11-01'] }]], [{}, [{ group: 'product', keys: [id] }]],
      [{}, [{ group: 'channel', keys: [] }]], [{}, [{ group: 'channel', keys: ['sms'] }]], [{}, [{ group: 'channel', keys: [1] }]],
      [{}, [{ group: 'channel', keys: ['whatsapp', 'whatsapp'] }]], [{}, [where[0], where[0]]], [{}, [{ group: 'label', keys: ["x' OR 1=1"] }]],
      [{}, [{ group: 'hour', keys: Array.from({ length: 13 }, (_, i) => String(i).padStart(2, '0')) }]],
      [{ outlook: true }, [{ group: 'weekday', keys: ['1'] }]],
      [{ measures: ['sales.revenue'] }, [{ group: 'product', keys: ['n:a\u0000b'] }]], [{ measures: ['sales.revenue'] }, [{ group: 'state', keys: ['x'.repeat(211)] }]],
      [{ measures: ['ads.spend'], group: 'ad' }, [{ group: 'adCampaign', keys: ['1'] }]],
      [{ measures: ['ads.spend'] }, [{ group: 'ad', keys: ['1'] }, { group: 'adCampaign', keys: ['1'] }]],
    ];
    for (const [patch, filter] of refused) {
      expect(() => parse({ ...card(), ...patch, where: filter }), JSON.stringify(filter)).toThrow(/^Invalid [a-z ]+$/);
    }
    expect(parse(card({ measures: ['sales.revenue'], where: [{ group: 'product', keys: ['n:Kurta, blue'] }] }))[0].where).toHaveLength(1);
  });

  it('refuses two cards with one id', () => {
    expect(() => parse(card(), card())).toThrow(AnalyticsInputError);
  });
});

describe('who may see a card', () => {
  it('keeps sales figures for admins and owners, like the shop sales report', async () => {
    expect((await run([card({ measures: ['sales.revenue'], group: 'product' })], week, {}, 'agent'))[0]).toMatchObject({ status: 'role', rows: [], totals: [] });
    expect(runs()).toEqual([]);
    expect((await run([card({ measures: ['sales.revenue'], group: 'product' })], week, {}, 'admin'))[0].status).toBe('ok');
  });

  it('answers role, locked and off without running the source, and still answers the others', async () => {
    h.features = { advanced_reports: false, web_chat: true };
    h.available = { calls: () => false };
    const cards = await run([
      card({ id: 'sales', measures: ['sales.orders'] }), card({ id: 'campaigns', measures: ['campaigns.sent'] }), card({ id: 'members', group: 'member' }),
      card({ id: 'webchat', measures: ['webchat.leads'] }), card({ id: 'calls', measures: ['calls.total'] }), card({ id: 'mixed', measures: ['chats.new', 'ads.clicks'] }),
    ], week, {}, 'viewer');
    expect(cards.map((c) => [c.id, c.status])).toEqual([
      ['sales', 'role'], ['campaigns', 'locked'], ['members', 'locked'], ['webchat', 'ok'], ['calls', 'off'], ['mixed', 'role'],
    ]);
    expect(runs().map((r) => r.source)).toEqual(['webchat']);
    expect(cards[0]).toMatchObject({ columns: [], rows: [], totals: [], previous: null });
    expect(h.planReads).toBe(1);
  });

  it('asks for the Team report when a card is filtered by member', async () => {
    h.features = { advanced_reports: false };
    const [c] = await run([card({ where: [{ group: 'member', keys: ['none'] }] })]);
    expect(c.status).toBe('locked');
    expect(runs()).toEqual([]);
  });

  it('reads the plan only when a card needs a feature', async () => {
    await run([card()]);
    expect(h.planReads).toBe(0);
  });
});

describe('running the sources', () => {
  it('runs one question for two cards that ask the same thing, with all their figures', async () => {
    reply(() => ({ rows: [{ key: '2026-11-13', values: { 'chats.new': 4, 'chats.resolved': 3 } }], totals: { 'chats.new': 4, 'chats.resolved': 3 } }));
    const [a, b] = await run([card(), card({ id: 'b', measures: ['chats.resolved'], group: 'day' })]);
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ source: 'chats', accountId: ACCOUNT, group: 'day', measures: ['chats.new', 'chats.resolved'],
      filters: { channel: null, whatsappConfigId: NUMBER } });
    expect([a.totals, b.totals]).toEqual([[4], [3]]);
    expect(a.columns).toEqual([{ key: 'chats.new', measure: 'chats.new', part: null }]);
  });

  it('keeps questions apart when their filter, their ranking or their currency rule differs', async () => {
    await run([card(), card({ id: 'b', channel: 'instagram' })]);
    expect(runs().map((r) => r.filters)).toEqual([{ channel: null, whatsappConfigId: NUMBER }, { channel: 'instagram', whatsappConfigId: null }]);
    h.runs = [];
    await run([card({ group: 'label' }), card({ id: 'b', group: 'label', measures: ['chats.resolved'] })]);
    expect(runs()).toHaveLength(2);
    h.runs = [];
    // Alone, orders count every currency; beside money, only the one shown.
    await run([card({ measures: ['sales.orders'] }), card({ id: 'b', measures: ['sales.revenue', 'sales.orders'] })]);
    expect(runs()).toHaveLength(2);
    // A source without channels never hears of the filters.
    expect(runs()[0].filters).toEqual({});
  });

  it('shares ranked groups, splits and ads only for the very same figures', async () => {
    const apart = async (a: Partial<ExploreQuery>, b: Partial<ExploreQuery>) => { h.runs = []; await run([card(a), card({ ...b, id: 'b' })]); return runs().length; };
    const both: Partial<ExploreQuery> = { group: 'label', measures: ['chats.new', 'chats.failed'] };
    expect(await apart(both, { group: 'label' })).toBe(2);
    expect(await apart(both, both)).toBe(1);
    expect(await apart({ measures: ['ads.spend'] }, { measures: ['ads.revenue'] })).toBe(2);
    expect(await apart({ split: 'channel' }, { split: 'channel', measures: ['chats.failed'] })).toBe(2);
  });

  it('answers error for the source that failed, and leaves the transaction usable for the rest', async () => {
    reply(({ source }) => {
      if (source === 'contacts') throw Object.assign(new Error('secret value'), { code: 'P2010', meta: { code: '57014' } });
      return { rows: [], totals: { 'chats.new': 2 } };
    });
    const cards = await run([card({ measures: ['contacts.new'] }), card({ id: 'b' })]);
    expect(cards.map((c) => c.status)).toEqual(['error', 'ok']);
    expect(cards[1].totals).toEqual([2]);
    expect(statements.filter((s) => s.includes('SAVEPOINT'))).toEqual([
      'SAVEPOINT explore_run', 'ROLLBACK TO SAVEPOINT explore_run', 'SAVEPOINT explore_run', 'RELEASE SAVEPOINT explore_run',
    ]);
    expect(vi.mocked(console.error).mock.calls).toEqual([['[analytics-explore] a source failed', { source: 'contacts', code: '57014' }]]);
  });

  it('keeps a card whose comparison failed', async () => {
    reply(({ range }) => {
      if (range.startDay !== week.startDay) throw new Error('slow');
      return { rows: [], totals: { 'chats.new': 2 } };
    });
    const [a] = await run([card()], week, { compare: true });
    expect(a).toMatchObject({ status: 'ok', totals: [2], previous: null, previousTotals: null });
  });

  it('stops asking when the time of the transaction is nearly used up', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    reply(() => { clock.mockReturnValue(start + 25_500); return { rows: [], totals: {} }; });
    const cards = await run([card(), card({ id: 'b', measures: ['contacts.new'] })]);
    clock.mockRestore();
    expect(cards.map((c) => c.status)).toEqual(['ok', 'error']);
    expect(runs()).toHaveLength(1);
  });
});

describe('rows', () => {
  it('fills hours of one day, days, weeks, months, hours and weekdays in order', async () => {
    const keys = async (patch: Partial<ExploreQuery>, range = week) => (await run([card(patch)], range))[0].rows.map((r) => r.key);
    const hours = await keys({}, today);
    expect(runs()[0].group).toBe('clock');
    expect([hours[0], hours.at(-1)]).toEqual(['2026-11-13T00', '2026-11-13T15']);
    expect(await keys({})).toHaveLength(7);
    expect(await keys({ group: 'week' }, custom('2026-10-28', '2026-11-10'))).toEqual(['2026-10-26', '2026-11-02', '2026-11-09']);
    expect(await keys({ group: 'month' }, custom('2025-12-31', '2026-03-01'))).toEqual(['2025-12-01', '2026-01-01', '2026-02-01', '2026-03-01']);
    const slots = await keys({ group: 'hour' });
    expect([slots.length, slots[0], slots[23]]).toEqual([24, '00', '23']);
    expect(await keys({ group: 'weekday' })).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    h.runs = [];
    await run([card()], custom('2026-01-01', '2026-06-30'));
    expect(runs()[0].group).toBe('week');
  });

  it('fills counts with zero and medians with nothing', async () => {
    reply(() => ({ rows: [{ key: '2026-11-12', values: { 'chats.new': 5, 'chats.firstReply': 60 } }], totals: { 'chats.new': 5, 'chats.firstReply': 60 } }));
    const [a] = await run([card({ measures: ['chats.new', 'chats.firstReply'] })]);
    expect(a.rows.slice(-2)).toEqual([{ key: '2026-11-12', values: [5, 60] }, { key: '2026-11-13', values: [0, null] }]);
    expect(a.totals).toEqual([5, 60]);
  });

  it('merges two sources by key', async () => {
    reply(({ source }) => (source === 'chats'
      ? { rows: [{ key: '1', values: { 'chats.new': 5 } }], totals: { 'chats.new': 5 } }
      : { rows: [{ key: '2', values: { 'contacts.new': 3 } }], totals: { 'contacts.new': 3 } }));
    const [a] = await run([card({ measures: ['chats.new', 'contacts.new'], group: 'weekday' })]);
    expect(a.rows.slice(0, 3).map((r) => r.values)).toEqual([[5, 0], [0, 3], [0, 0]]);
    expect(a.totals).toEqual([5, 3]);
  });

  it('puts the largest groups first and says when there are more', async () => {
    reply(() => ({ rows: Array.from({ length: 51 }, (_, i) => ({ key: `l${i}`, name: `Label ${i}`, values: { 'chats.new': i + 1 } })), totals: { 'chats.new': 900 } }));
    const [a] = await run([card({ group: 'label' })]);
    expect(a.rows).toHaveLength(50);
    expect(a.rows[0]).toEqual({ key: 'l50', name: 'Label 50', values: [51] });
    expect(a.more).toBe(true);
    expect(a.totals).toEqual([900]);
  });

  it('keeps a group whose rate is zero, and drops one with only empty counts', async () => {
    reply(() => ({ rows: [{ key: 'a', values: { 'campaigns.readRate': 0 } }, { key: 'b', values: { 'campaigns.readRate': 40 } }, { key: 'c', values: { 'campaigns.readRate': null } }], totals: {} }));
    expect((await run([card({ measures: ['campaigns.readRate'], group: 'campaign' })]))[0].rows.map((r) => r.key)).toEqual(['b', 'a']);
    reply(() => ({ rows: [{ key: 'a', values: { 'chats.new': 0 } }], totals: {} }));
    expect((await run([card({ group: 'label' })]))[0].rows).toEqual([]);
  });

  it('counts no buyers as zero, and shows the whole of today for bookings', async () => {
    const [a] = await run([card({ measures: ['sales.buyers', 'sales.average'] })]);
    expect(a.totals).toEqual([0, null]);
    const [b] = await run([card({ measures: ['bookings.total'] })], today);
    expect([b.rows.length, b.rows.at(-1)!.key]).toEqual([24, '2026-11-13T23']);
  });

  it('gives every part of a split a column, with the totals the database gives', async () => {
    reply(({ group }) => (group === 'label'
      // One chat with two labels: it counts under both, and once in the total.
      ? { rows: [{ key: 'x', part: 'whatsapp', values: { 'chats.new': 1 } }, { key: 'y', part: 'whatsapp', values: { 'chats.new': 1 } },
        { key: 'y', part: 'instagram', values: { 'chats.new': 3 } }], totals: { 'chats.new': 4 } }
      : { rows: [{ key: 'whatsapp', values: { 'chats.new': 1 } }, { key: 'instagram', values: { 'chats.new': 3 } }], totals: { 'chats.new': 4 } }));
    const [a] = await run([card({ group: 'label', split: 'channel' })]);
    expect(a.columns).toEqual([
      { key: 'chats.new:instagram', measure: 'chats.new', part: 'instagram' }, { key: 'chats.new:whatsapp', measure: 'chats.new', part: 'whatsapp' },
    ]);
    expect(a.rows).toEqual([{ key: 'y', values: [3, 1] }, { key: 'x', values: [0, 1] }]);
    expect(a.totals).toEqual([3, 1]);
  });

  it('adds up the parts itself over time, where rows are complete', async () => {
    reply(() => ({ rows: [{ key: '2026-11-12', part: 'whatsapp', values: { 'chats.new': 1 } }, { key: '2026-11-13', part: 'whatsapp', values: { 'chats.new': 2 } }], totals: {} }));
    const [a] = await run([card({ split: 'channel' })]);
    expect(runs()).toHaveLength(1);
    expect(a.totals).toEqual([3]);
  });

  it('has neither columns nor rows for a split with nothing in it', async () => {
    const [a] = await run([card({ split: 'channel' })]);
    expect(a).toMatchObject({ status: 'ok', columns: [], rows: [], totals: [] });
  });
});

describe('the period before', () => {
  const both = (now: SourceResult, before: SourceResult, range = week) =>
    reply((r) => (r.range.startDay === range.startDay ? now : before));

  it('lines days up by position, with nothing where a shorter month has no such day', async () => {
    const march = parseRange({ preset: 'last_month' }, 'UTC', new Date('2026-04-10T10:00:00Z'));
    both({ rows: [], totals: { 'chats.new': 1 } }, { rows: [{ key: '2026-02-02', values: { 'chats.new': 9 } }], totals: { 'chats.new': 9 } }, march);
    const [a] = await run([card()], march, { compare: true });
    expect(a.previous).toHaveLength(31);
    expect(a.previous!.slice(0, 3)).toEqual([[0], [9], [0]]);
    expect(a.previous!.slice(27)).toEqual([[0], [null], [null], [null]]);
    expect(a.previousTotals).toEqual([9]);
  });

  it('lines other groups up by key; a group the cut list may have held is unknown', async () => {
    const now = { rows: [{ key: 'x', values: { 'chats.new': 5 } }, { key: 'y', values: { 'chats.new': 4 } }], totals: { 'chats.new': 9 } };
    both(now, { rows: [{ key: 'y', values: { 'chats.new': 2 } }], totals: { 'chats.new': 2 } });
    expect((await run([card({ group: 'label' })], week, { compare: true }))[0].previous).toEqual([[0], [2]]);
    both(now, { rows: Array.from({ length: 51 }, (_, i) => ({ key: i ? `l${i}` : 'y', values: { 'chats.new': 60 - i } })), totals: { 'chats.new': 2000 } });
    expect((await run([card({ group: 'label' })], week, { compare: true }))[0].previous).toEqual([[null], [60]]);
  });

  it('does not compare a cut week with a whole one', async () => {
    // Sunday to Tuesday after: weeks of 1, 7 and 2 days; the ten days before: 4 and 6.
    reply(() => ({ rows: [], totals: {} }));
    const [a] = await run([card({ group: 'week' })], custom('2026-11-01', '2026-11-10'), { compare: true });
    expect(a.rows).toHaveLength(3);
    expect(a.previous).toEqual([[null], [null], [null]]);
    const march = parseRange({ preset: 'last_month' }, 'UTC', new Date('2026-04-10T10:00:00Z'));
    const [b] = await run([card({ group: 'month' })], march, { compare: true });
    expect(b.previous).toEqual([[0]]);
  });

  it('still compares when this period has no money yet', async () => {
    both({ rows: [], totals: {} }, { rows: [{ key: '1', values: { 'sales.revenue': 900 } }], totals: { 'sales.revenue': 900 }, currency: 'INR' });
    const [a] = await run([card({ measures: ['sales.revenue'], group: 'weekday' })], week, { compare: true });
    expect(a).toMatchObject({ currency: 'INR', totals: [0], previousTotals: [900] });
  });

  it('is null when not asked for', async () => {
    expect((await run([card()]))[0]).toMatchObject({ previous: null, previousTotals: null });
    expect(runs()).toHaveLength(1);
  });

  it('leaves out money in another currency than this period', async () => {
    const money = (currency: string): SourceResult => ({ rows: [{ key: '1', values: { 'sales.revenue': 500, 'sales.orders': 2 } }],
      totals: { 'sales.revenue': 500, 'sales.orders': 2 }, currency });
    both(money('INR'), money('USD'));
    const [a] = await run([card({ measures: ['sales.revenue', 'sales.orders'], group: 'weekday' })], week, { compare: true });
    expect(a).toMatchObject({ currency: 'INR', totals: [500, 2], previousTotals: [null, 2] });
    expect(a.previous![0]).toEqual([null, 2]);
  });
});

describe('money of two sources', () => {
  it('stays in the first one\'s currency and leaves the other out', async () => {
    reply(({ source, measures }) => ({
      rows: [{ key: '2026-11-13', values: Object.fromEntries(measures.map((m) => [m, 100])) as Partial<Record<MeasureId, number>> }],
      totals: Object.fromEntries(measures.map((m) => [m, 100])), currency: source === 'sales' ? 'INR' : 'USD',
    }));
    const [a] = await run([card({ measures: ['sales.revenue', 'ads.spend', 'ads.clicks'] })]);
    expect(a).toMatchObject({ currency: 'INR', otherCurrencies: true, totals: [100, null, 100] });
    expect(a.rows.at(-1)!.values).toEqual([100, null, 100]);
    expect(a.rows[0].values).toEqual([0, null, 0]);
  });
});

describe('filters', () => {
  const only = (group: 'channel' | 'weekday' | 'month' | 'day', ...keys: string[]) => [{ group, keys }];

  it('reach every question of a card, and keep it apart from the same card without them', async () => {
    const where = only('channel', 'whatsapp');
    await run([card({ id: 'a', where, outlook: true }), card({ id: 'b' })], week, { compare: true });
    expect(runs().filter((r) => r.where.length).map((r) => r.where)).toEqual([where, where, where]);
    expect(runs().filter((r) => !r.where.length)).toHaveLength(2);
    h.runs = [];
    reply(({ split }) => ({ rows: [{ key: 'whatsapp', ...(split && { part: 'open' }), values: { 'deals.created': 1 } }], totals: { 'deals.created': 1 } }));
    await run([card({ measures: ['deals.created'], group: 'pipeline', split: 'dealStatus', where: [{ group: 'dealStatus', keys: ['open'] }] })]);
    expect(runs().every((r) => r.where.length === 1)).toBe(true);
  });

  it('leave out the days that were not chosen instead of showing them as zero', async () => {
    const [monday, november] = await run([
      card({ id: 'a', group: 'day', where: only('weekday', '1') }), card({ id: 'b', group: 'day', where: only('day', '2026-11-10', '2026-11-12') }),
    ]);
    expect(monday.rows.map((r) => r.key)).toEqual(['2026-11-09']);
    expect(november.rows.map((r) => r.key)).toEqual(['2026-11-10', '2026-11-12']);
  });

  it('compare with nothing when a date was chosen, but still when a weekday was', async () => {
    const [date, weekday] = await run([card({ id: 'a', where: only('day', '2026-11-10') }), card({ id: 'b', where: only('weekday', '1') })], week, { compare: true });
    expect(date.previous).toBeNull();
    expect(weekday.previous).not.toBeNull();
  });

  it('do not compare five Mondays with four, but still compare a median', async () => {
    reply(({ measures }) => ({ rows: [{ key: 'whatsapp', values: { [measures[0]]: 8 } }], totals: { [measures[0]]: 8 } }));
    // October 2026 has four Mondays, the 31 days before it five.
    const range = custom('2026-10-01', '2026-10-31');
    const where = only('weekday', '1');
    const [count, median, even] = await run([
      card({ id: 'a', group: 'channel', where }), card({ id: 'b', group: 'channel', measures: ['chats.firstReply'], where }),
      card({ id: 'c', group: 'channel', where: only('weekday', '7') }),
    ], range, { compare: true });
    expect([count.previousTotals, count.previous]).toEqual([[null], [[null]]]);
    expect([median.previousTotals, median.previous]).toEqual([[8], [[8]]]);
    expect(even.previousTotals).toEqual([8]);
  });

  it('leave out the hours of one day that were not chosen', async () => {
    const [chart] = await run([card({ where: [{ group: 'hour', keys: ['09'] }] })], today);
    expect(chart.rows.map((r) => r.key)).toEqual(['2026-11-13T09']);
  });

  it('list only the chosen labels, though a chat has others too', async () => {
    const [a, b] = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
    reply(() => ({ rows: [{ key: a, values: { 'chats.new': 2 } }, { key: b, values: { 'chats.new': 1 } }], totals: { 'chats.new': 2 } }));
    const [labels] = await run([card({ group: 'label', where: [{ group: 'label', keys: [a] }] })]);
    expect(labels.rows.map((r) => r.key)).toEqual([a]);
  });
});

describe('outlook', () => {
  const asked = card({ group: 'day', outlook: true });

  it('hands over 56 zero-filled days before the period and its complete days, without today', async () => {
    reply(({ range }) => ({ rows: [{ key: range.startDay, values: { 'chats.new': 8 } }], totals: { 'chats.new': 8 } }));
    const [a] = await run([asked]);
    expect(a.outlook).not.toBeNull();
    expect(runs()[1].range).toMatchObject({ startDay: '2026-09-12', endDay: '2026-11-12', days: 62, to: today.from });
    const [history, shown, ahead] = h.outlook[0] as [{ key: string; value: number }[], string[], number];
    expect(history).toHaveLength(62);
    expect(history.slice(0, 2)).toEqual([{ key: '2026-09-12', value: 8 }, { key: '2026-09-13', value: 0 }]);
    expect([shown.length, shown.at(-1), ahead]).toEqual([7, '2026-11-13', 7]);
  });

  it('looks no further ahead for a period in the past, and keeps its last day', async () => {
    await run([asked], custom('2026-10-01', '2026-10-10'));
    const [history, , ahead] = h.outlook[0] as [{ key: string }[], string[], number];
    expect([history.at(-1)!.key, ahead]).toEqual(['2026-10-10', 0]);
  });

  it('is left out for a short or long period, and when money was in another currency', async () => {
    expect((await run([asked], custom('2026-11-01', '2026-11-06')))[0].outlook).toBeNull();
    expect((await run([asked], custom('2026-07-01', '2026-10-31')))[0].outlook).toBeNull();
    reply(({ range }) => ({ rows: [], totals: { 'sales.revenue': 0 }, currency: range.days === 7 ? 'INR' : 'USD' }));
    expect((await run([card({ measures: ['sales.revenue'], outlook: true })]))[0].outlook).toBeNull();
    expect(h.outlook).toEqual([]);
  });
});
