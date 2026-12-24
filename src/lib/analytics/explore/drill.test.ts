import { describe, expect, it } from 'vitest';
import { newCard } from './dashboard-ops';
import { appliedTo, drilled, insideOf, markFilter, stepsOf } from './drill';

const only = (group: 'channel' | 'product' | 'month' | 'hour' | 'state', key: string, from?: string) => ({ group, values: [{ key, name: key }], ...(from && { from }) });

describe('looking inside a mark', () => {
  it('turns a point in time into the time it covers', () => {
    expect(markFilter('time', '2026-12-01', 'Dec', 'month')).toEqual({ group: 'month', values: [{ key: '2026-12-01', name: 'Dec' }] });
    expect(markFilter('time', '2026-12-01T09', '9 am', 'hour')).toEqual({ group: 'hour', values: [{ key: '09', name: '9 am' }] });
    expect(markFilter('channel', 'whatsapp', 'WhatsApp', 'day')).toEqual({ group: 'channel', values: [{ key: 'whatsapp', name: 'WhatsApp' }] });
    expect(markFilter('product', 'other', 'Other', 'day')).toBeNull();
  });

  it('offers shorter steps of time and the other groupings', () => {
    const month = insideOf(newCard('a', { group: 'month' }), only('month', '2026-12-01'));
    expect(month).toEqual(['day', 'week', 'hour', 'weekday', 'channel', 'member', 'label']);
    expect(insideOf(newCard('a', { group: 'channel' }), only('channel', 'whatsapp'))).toEqual(['time', 'hour', 'weekday', 'member', 'label']);
    // A campaign and its ads are stored apart, so one cannot filter the other.
    expect(insideOf(newCard('a', { measures: ['ads.spend'], group: 'adCampaign' }), { group: 'adCampaign', values: [{ key: '1', name: 'A' }] })).toEqual(['time', 'weekday']);
    expect(insideOf(newCard('a', { measures: ['ads.spend'], group: 'ad' }), { group: 'ad', values: [{ key: '1', name: 'A' }] })).toEqual(['time', 'weekday']);
  });

  it('keeps days and weeks on the step after a month', () => {
    const card = newCard('a', { group: 'channel', where: [only('month', '2026-12-01')] });
    expect(insideOf(card, only('channel', 'whatsapp'))).toEqual(['day', 'week', 'hour', 'weekday', 'member', 'label']);
  });

  it('draws the card inside the mark and leaves the saved one alone', () => {
    const card = newCard('a', { group: 'time', outlook: true, kind: 'area' });
    const inside = drilled(card, [{ filter: only('month', '2026-12-01'), to: 'day' }]);
    expect(inside).toMatchObject({ group: 'day', outlook: false, kind: 'area', where: [{ group: 'month' }] });
    expect(card.where).toEqual([]);
    expect(drilled(card, [])).toBe(card);
    // Inside a state there are no states to draw.
    const map = newCard('m', { measures: ['sales.revenue'], group: 'state', kind: 'map' });
    expect(drilled(map, [{ filter: only('state', 'goa'), to: 'product' }])).toMatchObject({ kind: 'columns', group: 'product' });
  });
});

describe('steps under a card that was changed', () => {
  it('are left out when its figures cannot answer them', () => {
    const steps = [{ filter: only('month', '2026-12-01'), to: 'product' as const }];
    expect(stepsOf(newCard('a', { measures: ['sales.revenue'] }), steps)).toBe(steps);
    expect(stepsOf(newCard('a'), steps)).toEqual([]);
    expect(stepsOf(newCard('a'), undefined)).toEqual([]);
  });
});

describe('the filters of a chart', () => {
  it('puts its own before those of the page and names what it cannot take', () => {
    const card = newCard('a', { where: [only('channel', 'instagram')] });
    expect(appliedTo(card, [only('channel', 'whatsapp'), only('product', 'x')])).toEqual({
      where: [{ group: 'channel', keys: ['instagram'] }], skipped: ['product'], picked: null,
    });
  });

  it('names the page filter that no longer fits', () => {
    const where = (['orderSource', 'payment', 'buyer', 'state'] as const).map((group) => ({ group, values: [{ key: 'x', name: 'x' }] }));
    const { where: asked, skipped } = appliedTo(newCard('a', { measures: ['sales.revenue'], where }), [only('product', 'p')]);
    expect([asked.length, skipped]).toEqual([4, ['product']]);
  });

  it('stays whole when one of its own marks filters the page', () => {
    const mark = only('channel', 'whatsapp', 'a');
    expect(appliedTo(newCard('a', { group: 'channel', kind: 'bars' }), [mark])).toEqual({ where: [], skipped: [], picked: mark });
    expect(appliedTo(newCard('b'), [mark]).where).toEqual([{ group: 'channel', keys: ['whatsapp'] }]);
  });
});
