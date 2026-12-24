import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import { GROUPS, isTimeGroup, MEASURE_IDS, SOURCES } from '@/lib/analytics/explore/catalogue';
import { newCard } from '@/lib/analytics/explore/dashboard-ops';
import type { ExploreAnswer } from '@/lib/analytics/explore/types';
import { misfit, VIZ_KINDS, type VizMisfit } from '@/lib/analytics/viz';
import { FIXED_VALUES, toCsvRows, toViz, type VizWords } from './to-viz';

const words: VizWords = {
  value: (_group, row) => ({ label: row.name ?? row.key, long: row.name ?? row.key }),
  measure: (id) => id,
  calc: ({ op, a, b }) => `${a} ${op} ${b}`,
  part: (_group, key) => key,
  other: 'Other',
};

const answer = (patch: Partial<ExploreAnswer>): ExploreAnswer => ({
  id: 'a', status: 'ok', columns: [], rows: [], totals: [], previous: null, previousTotals: null,
  currency: null, otherCurrencies: false, more: false, outlook: null, ...patch,
});
const column = (measure: ExploreAnswer['columns'][number]['measure'], part: string | null = null) =>
  ({ key: part ? `${measure}:${part}` : measure, measure, part });
const rows = (...values: number[]) => values.map((v, i) => ({ key: `k${i}`, name: `n${i}`, values: [v] }));

describe('toViz', () => {
  it('orders split parts and everything that goes with them', () => {
    const card = newCard('a', { split: 'channel', compare: true });
    const { data, shape } = toViz(card, answer({
      columns: [column('chats.new', 'none'), column('chats.new', 'instagram'), column('chats.new', 'whatsapp')],
      rows: [{ key: '2026-12-01', values: [1, 2, 3] }],
      totals: [1, 2, 3], previous: [[4, null, 6]], previousTotals: [4, 5, 6],
    }), words, 30);
    expect(data.columns.map((c) => [c.name, c.color])).toEqual([
      ['whatsapp', 'var(--viz-whatsapp)'], ['instagram', 'var(--viz-instagram)'], ['none', 'var(--muted-foreground)'],
    ]);
    expect(data.rows[0].values).toEqual([3, 2, 1]);
    expect([data.totals, data.previous, data.previousTotals]).toEqual([[3, 2, 1], [[6, null, 4]], [6, 5, 4]]);
    expect(shape).toMatchObject({ time: true, daily: true, split: true, rows: 1 });
  });

  it('keeps the colour of a part when others are missing', () => {
    const card = newCard('a', { measures: ['sales.revenue'], split: 'marketing' });
    const { data } = toViz(card, answer({ columns: [column('sales.revenue', 'campaign'), column('sales.revenue', 'ad')] }), words);
    expect(data.columns.map((c) => [c.name, c.color])).toEqual([['ad', 'var(--viz-2)'], ['campaign', 'var(--viz-3)']]);
  });

  it('gives further figures colours of their own and marks a fall as good', () => {
    const { data } = toViz(newCard('a', { measures: ['chats.firstReply', 'chats.resolution'], color: 3 }),
      answer({ columns: [column('chats.firstReply'), column('chats.resolution')] }), words);
    expect(data.columns.map((c) => c.color)).toEqual(['var(--viz-3)', 'var(--viz-4)']);
    expect(data.columns[0].lowerIsBetter).toBe(true);
  });

  it('folds an additive figure into Other and colours the rows', () => {
    const card = newCard('a', { group: 'campaign', measures: ['campaigns.sent'], kind: 'donut', limit: 5 });
    const { data } = toViz(card, answer({ columns: [column('campaigns.sent')], rows: rows(1, 2, 3, 4, 5, 6, 7) }), words);
    expect(data.rows.map((r) => r.values[0])).toEqual([7, 6, 5, 4, 3, 3]);
    expect(data.rows.at(-1)).toMatchObject({ label: 'Other', color: 'var(--muted-foreground)' });
    expect(data.rows[0].color).toBe('var(--viz-1)');
  });

  it('cuts orders by product at the limit, since an order counts under each product', () => {
    const card = newCard('a', { group: 'product', measures: ['sales.orders'], kind: 'bars', limit: 5 });
    const { data } = toViz(card, answer({ columns: [column('sales.orders')], rows: rows(1, 2, 3, 4, 5, 6, 7) }), words);
    expect(data.columns[0].additive).toBe(false);
    expect(data.rows.map((r) => r.key)).toEqual(['k6', 'k5', 'k4', 'k3', 'k2']);
  });

  it('sorts by name with Other last', () => {
    const card = newCard('a', { group: 'campaign', measures: ['campaigns.sent'], kind: 'bars', limit: 5, sort: 'name' });
    const { data } = toViz(card, answer({ columns: [column('campaigns.sent')], rows: rows(1, 2, 3, 4, 5, 6, 7) }), words);
    expect(data.rows.map((r) => r.label)).toEqual(['n2', 'n3', 'n4', 'n5', 'n6', 'Other']);
  });

  it('keeps weekdays in order', () => {
    const { data } = toViz(newCard('a', { group: 'weekday', kind: 'columns' }),
      answer({ columns: [column('chats.new')], rows: [{ key: '1', values: [1] }, { key: '2', values: [9] }] }), words);
    expect(data.rows.map((r) => r.key)).toEqual(['1', '2']);
    expect(data.time).toBe(false);
  });

  it('lines the outlook up with the rows', () => {
    const { data } = toViz(newCard('a', { outlook: true }), answer({
      columns: [column('chats.new')],
      rows: [{ key: '2026-12-01', values: [1] }, { key: '2026-12-02', values: [20] }],
      outlook: {
        band: [{ key: '2026-12-02', low: 2, high: 4 }],
        odd: [{ key: '2026-12-02', value: 20, low: 2, high: 4 }],
        next: [{ key: '2026-12-03', value: 3, low: 2, high: 5 }],
      },
    }), words, 30);
    expect(data.outlook).toEqual({
      low: [null, 2], high: [null, 4], odd: [1],
      next: [{ label: '2026-12-03', long: '2026-12-03', value: 3, low: 2, high: 5 }],
    });
  });

  it('knows weeks are not days', () => {
    const { shape } = toViz(newCard('a'), answer({ columns: [column('chats.new')], rows: [{ key: '2026-09-07', values: [1] }] }), words, 120);
    expect(shape.daily).toBe(false);
  });

  it('adds a calculation as the last column, or shows only its result', () => {
    const calc = { op: 'minus' as const, a: 'sales.revenue' as const, b: 'ads.spend' as const, only: false };
    const given = answer({ columns: [column('sales.revenue'), column('ads.spend')], rows: [{ key: '2026-12-01', values: [500, 700] }], totals: [500, 700] });
    const card = newCard('a', { measures: ['sales.revenue', 'ads.spend'], group: 'day', calc });
    const { data } = toViz(card, given, words, 30);
    expect(data.columns.map((c) => c.key)).toEqual(['sales.revenue', 'ads.spend', 'calc']);
    expect([data.rows[0].values, data.totals]).toEqual([[500, 700, -200], [500, 700, -200]]);
    const alone = toViz({ ...card, calc: { ...calc, only: true } }, given, words, 30);
    expect([alone.data.columns.map((c) => c.name), alone.data.rows[0].values]).toEqual([['sales.revenue minus ads.spend'], [-200]]);
  });

  it('counts a split with one part left as several, as saving does', () => {
    const { data, shape } = toViz(newCard('a', { split: 'channel' }), answer({ columns: [column('chats.new', 'whatsapp')], rows: [{ key: '2026-12-01', values: [3] }] }), words, 30);
    expect(data.columns).toHaveLength(1);
    expect(misfit('waterfall', shape)).toBe('needsOneFigure');
    expect(misfit('stacked', shape)).toBeNull();
  });

  it('refuses parts of a whole when one is below zero', () => {
    const calc = { op: 'minus' as const, a: 'sales.revenue' as const, b: 'ads.spend' as const, only: true };
    const { shape } = toViz(newCard('a', { measures: ['sales.revenue', 'ads.spend'], group: 'weekday', calc }), answer({
      columns: [column('sales.revenue'), column('ads.spend')], rows: [{ key: '1', values: [500, 200] }, { key: '2', values: [100, 250] }], totals: [600, 450],
    }), words);
    expect([misfit('donut', shape), misfit('waterfall', shape)]).toEqual(['needsPositive', null]);
  });

  it('puts what lies past the end of the list into "Other"', () => {
    const given = { columns: [column('sales.revenue')], rows: rows(9, 8, 7, 6, 5, 4, 3), totals: [50] };
    const last = (more: boolean) => toViz(newCard('a', { measures: ['sales.revenue'], group: 'product', limit: 5 }), answer({ ...given, more }), words).data.rows.at(-1);
    expect(last(true)).toMatchObject({ key: 'other', values: [15] });
    expect(last(false)).toMatchObject({ key: 'other', values: [7] });
  });

  it('keeps every state for the map', () => {
    const given = answer({ columns: [column('sales.revenue')], rows: rows(9, 8, 7, 6, 5, 4, 3), totals: [42] });
    const { data, shape } = toViz(newCard('a', { measures: ['sales.revenue'], group: 'state', kind: 'map', limit: 5 }), given, words);
    expect([data.rows.length, misfit('map', shape)]).toEqual([7, null]);
    expect(misfit('map', toViz(newCard('a', { measures: ['sales.revenue'], group: 'product' }), given, words).shape)).toBe('needsStates');
  });

  it('writes the table for a download', () => {
    const { data } = toViz(newCard('a', { group: 'weekday' }), answer({ columns: [column('chats.new')], rows: [{ key: '1', values: [2] }] }), words);
    expect(toCsvRows(data, (v) => String(v))).toEqual({ columns: ['', 'chats.new'], rows: [['1', '2']] });
  });
});

describe('words of the catalogue', () => {
  const has = (path: string) => typeof path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], en.Analytics) === 'string';
  const misfits: Record<VizMisfit, true> = {
    needsTime: true, needsGroups: true, needsOneFigure: true, needsTwoFigures: true,
    needsParts: true, needsThreeGroups: true, needsDays: true, oneUnit: true, needsSplit: true, needsMoreFigures: true, needsPositive: true, needsStates: true,
  };

  it('has an English text for every id', () => {
    const keys = [
      ...MEASURE_IDS.map((id) => `measures.${id}`),
      ...GROUPS.map((id) => `groups.${id}`),
      ...Object.keys(SOURCES).map((id) => `sources.${id}`),
      ...VIZ_KINDS.map((id) => `kinds.${id}`),
      ...Object.keys(misfits).map((id) => `misfit.${id}`),
      ...GROUPS.filter((g) => !isTimeGroup(g) && g !== 'hour' && g !== 'weekday').map((g) => `values.${g}.none`),
      ...Object.entries(FIXED_VALUES).flatMap(([group, list]) => list.map((key) => `values.${group}.${key}`)),
      'other', 'title.by', 'title.bySplit', 'title.overTime', 'title.overTimeSplit',
    ];
    expect(keys.filter((key) => !has(`builder.${key}`))).toEqual([]);
  });
});
