import { describe, expect, it } from 'vitest';
import { misfit } from '@/lib/analytics/viz';
import { MAX_DASHBOARDS, MAX_DASHBOARD_CARDS, type Dashboard } from './dashboard';
import { tidy } from './layout';
import { fitCard, newCard, readDashboards, readFilters, setKind, shapeOf, TEMPLATES } from './dashboard-ops';

const board = (patch: Record<string, unknown> = {}) => ({ id: 'd1', name: 'Mine', cards: [newCard('c1')], updatedAt: '2026-01-01T00:00:00.000Z', ...patch });

describe('readDashboards', () => {
  it('keeps a valid dashboard as it was', () => {
    expect(readDashboards([board()])).toEqual([board()]);
  });

  it('never throws on rubbish', () => {
    for (const raw of [null, undefined, 1, 'x', {}, [null, 1, 'x', []], [board({ cards: 'x' })], [board({ name: '  ' })], [board({ id: 'a b' })]]) {
      expect(readDashboards(raw)).toEqual([]);
    }
  });

  it('drops a card with any field outside the catalogue', () => {
    const bad = [
      { kind: 'sparkles' }, { measures: ['chats.new; drop'] }, { measures: [] }, { group: 'password' }, { split: 'x' }, { w: '8' },
      { limit: 1000 }, { target: -1 }, { target: '5' }, { sort: 'x' }, { channel: 'sms' }, { color: 9 }, { color: 1.5 }, { y: null }, { id: '<x>' },
    ].map((patch, i) => ({ ...newCard(`c${i}`), ...patch }));
    expect(readDashboards([board({ cards: [...bad, newCard('ok')] })])[0].cards.map((c) => c.id)).toEqual(['ok']);
  });

  it('copies known fields only, clamps texts and de-duplicates ids', () => {
    const card = { ...newCard('c1'), title: 't'.repeat(200), extra: 1 };
    const [first, ...rest] = readDashboards([board({ name: 'n'.repeat(200), cards: [card, card] }), board()]);
    expect(rest).toEqual([]);
    expect(first.name).toHaveLength(60);
    expect(first.cards).toHaveLength(1);
    expect(first.cards[0].title).toHaveLength(80);
    expect(first.cards[0]).not.toHaveProperty('extra');
  });

  it('drops a filter key the server would refuse', () => {
    const filter = (group: string, key: string) => ({ group, values: [{ key, name: 'x' }] });
    expect(readFilters([filter('member', 'not-an-id'), filter('weekday', '8'), filter('product', `n:${'x'.repeat(500)}`)]).map((f) => f.group)).toEqual(['product']);
  });

  it('caps dashboards and cards', () => {
    const cards = Array.from({ length: MAX_DASHBOARD_CARDS + 3 }, (_, i) => newCard(`c${i}`));
    const many = Array.from({ length: MAX_DASHBOARDS + 3 }, (_, i) => board({ id: `d${i}`, cards }));
    const read: Dashboard[] = readDashboards(many);
    expect(read).toHaveLength(MAX_DASHBOARDS);
    expect(read[0].cards).toHaveLength(MAX_DASHBOARD_CARDS);
  });
});

describe('fitCard', () => {
  it('drops what no longer fits and picks a type that does', () => {
    const card = { ...newCard('c1'), measures: ['ads.spend' as const], group: 'member' as const, split: 'channel' as const, kind: 'donut' as const, outlook: true };
    expect(fitCard(card)).toMatchObject({ group: 'time', split: null, outlook: true, kind: 'line' });
  });

  it('keeps an outlook only for one additive figure by day', () => {
    expect(newCard('a', { outlook: true }).outlook).toBe(true);
    expect(newCard('b', { outlook: true, group: 'week' }).outlook).toBe(false);
    expect(newCard('c', { outlook: true, measures: ['chats.firstReply'] }).outlook).toBe(false);
    expect(newCard('d', { outlook: true, split: 'channel' }).outlook).toBe(false);
  });

  it('keeps radar and calendar before the answer is known', () => {
    expect(newCard('a', { kind: 'radar', group: 'weekday' }).kind).toBe('radar');
    expect(newCard('b', { kind: 'calendar' }).kind).toBe('calendar');
  });

  it('treats a split as parts of one figure', () => {
    expect(newCard('a', { kind: 'stacked', split: 'channel' }).kind).toBe('stacked');
  });

  it('does not draw overlapping groups as parts of a whole', () => {
    expect(newCard('a', { kind: 'donut', measures: ['sales.orders'], group: 'product' }).kind).toBe('bars');
  });

  it('changes only the type with setKind', () => {
    const card = newCard('a', { outlook: true, target: 5 });
    expect(setKind(setKind(card, 'table'), card.kind)).toEqual(card);
    expect(setKind(newCard('b', { kind: 'number' }), 'line').h).toBe(28);
  });
});

describe('TEMPLATES', () => {
  it('holds only cards that fit', () => {
    expect(TEMPLATES.map((t) => t.key)).toEqual(['overview', 'sales', 'team', 'campaigns', 'ads', 'blank']);
    for (const card of TEMPLATES.flatMap((t) => t.cards)) {
      expect(fitCard(card)).toEqual(card);
      expect(misfit(card.kind, shapeOf(card, 8))).toBeNull();
    }
    expect(readDashboards([board({ cards: TEMPLATES[0].cards })])[0].cards).toEqual(TEMPLATES[0].cards);
  });

  it('leaves no gap in the page', () => {
    for (const { cards } of TEMPLATES) {
      const bottom = Math.max(0, ...cards.map((c) => c.y + c.h));
      expect(cards.reduce((sum, c) => sum + c.w * c.h, 0)).toBe(24 * bottom);
      expect(tidy(cards)).toEqual(cards);
    }
  });
});
