import { describe, expect, it } from 'vitest';

import { newCard } from '@/lib/analytics/explore/dashboard-ops';
import { MAX_CARDS } from '@/lib/analytics/explore/catalogue';
import { batchesOf, queryOf, questionKey, withChannel } from './use-explore';

const card = (id: string, patch = {}) => queryOf(newCard(id, patch));

describe('queryOf', () => {
  it('sends only what the server answers', () => {
    expect(queryOf(newCard('a', { title: 'Mine', color: 3 }))).toEqual({ id: 'a', measures: ['chats.new'], group: 'time', split: null, channel: null, where: [], outlook: false });
  });

  it('drops an outlook and a channel that do not apply', () => {
    const odd = { ...newCard('a', { measures: ['sales.revenue'], group: 'weekday' }), outlook: true, channel: 'instagram' as const };
    expect(queryOf(odd)).toMatchObject({ outlook: false, channel: null });
    expect(card('a', { outlook: true, channel: 'instagram' })).toMatchObject({ outlook: true, channel: 'instagram' });
  });
});

describe('filters of the page', () => {
  const only = [{ group: 'product' as const, values: [{ key: 'p1', name: 'Saree' }] }, { group: 'label' as const, values: [{ key: 'none', name: 'None' }] }];

  it('reach the charts that know them, by key and without the names', () => {
    expect(queryOf(newCard('a'), only).where).toEqual([{ group: 'label', keys: ['none'] }]);
    expect(queryOf(newCard('a', { measures: ['sales.revenue'] }), only).where).toEqual([{ group: 'product', keys: ['p1'] }]);
  });

  it('make another question of the same chart', () => {
    expect(questionKey(queryOf(newCard('a'), only))).not.toBe(questionKey(queryOf(newCard('a'))));
  });
});

describe('withChannel', () => {
  it('gives the page channel to chat figures without one of their own', () => {
    expect(withChannel(card('a'), 'instagram').channel).toBe('instagram');
    expect(withChannel(card('a', { channel: 'whatsapp' }), 'instagram').channel).toBe('whatsapp');
    expect(withChannel(card('a', { measures: ['sales.revenue'] }), 'instagram').channel).toBeNull();
    expect(withChannel(card('a'), '').channel).toBeNull();
  });
});

describe('questionKey', () => {
  it('ignores who asks and how it is drawn', () => {
    expect(questionKey(card('a', { kind: 'area', w: 24 }))).toBe(questionKey(card('b')));
    expect(questionKey(card('a', { channel: 'instagram' }))).not.toBe(questionKey(card('a')));
  });
});

describe('batchesOf', () => {
  it('asks each missing question once, up to the limit per request', () => {
    const groups = ['time', 'day', 'week', 'month', 'hour', 'weekday', 'channel', 'member'] as const;
    const queries = [...groups.map((group, i) => card(`c${i}`, { group })), card('copy', { group: 'time' })];
    const batches = batchesOf(queries, (key) => key === questionKey(card('x', { group: 'day' })));
    expect(batches.map((b) => b.length)).toEqual([MAX_CARDS, 1]);
    expect(new Set(batches.flat().map((q) => q.key)).size).toBe(7);
  });

  it('asks nothing when everything is known', () => {
    expect(batchesOf([card('a')], () => true)).toEqual([]);
  });
});
