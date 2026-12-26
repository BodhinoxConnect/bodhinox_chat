import { describe, expect, it } from 'vitest';
import type { VizData } from '@/lib/analytics/viz';
import { calcAdds, calcsFor, calcUnit, calcValue, linesOf } from './calc';

describe('a figure worked out from two others', () => {
  it('knows what the result is counted in', () => {
    expect(calcUnit({ op: 'divide', a: 'ads.spend', b: 'sales.orders' })).toBe('money');
    expect(calcUnit({ op: 'divide', a: 'sales.revenue', b: 'ads.spend' })).toBe('ratio');
    expect(calcUnit({ op: 'percent', a: 'chats.resolved', b: 'chats.new' })).toBe('percent');
    expect(calcUnit({ op: 'minus', a: 'sales.revenue', b: 'ads.spend' })).toBe('money');
    // Nothing a reader could use.
    expect(calcUnit({ op: 'minus', a: 'sales.revenue', b: 'sales.orders' })).toBeNull();
    expect(calcUnit({ op: 'divide', a: 'sales.orders', b: 'ads.spend' })).toBeNull();
    expect(calcUnit({ op: 'plus', a: 'chats.firstReply', b: 'chats.resolution' })).toBeNull();
    expect(calcUnit({ op: 'percent', a: 'campaigns.readRate', b: 'campaigns.sent' })).toBeNull();
    expect(calcUnit({ op: 'minus', a: 'chats.new', b: 'chats.new' })).toBeNull();
  });

  it('offers a sum once and the rest in both directions', () => {
    expect(calcsFor(['chats.new', 'chats.resolved']).map((c) => `${c.op} ${c.a}`)).toEqual([
      'minus chats.new', 'plus chats.new', 'divide chats.new', 'percent chats.new', 'minus chats.resolved', 'divide chats.resolved', 'percent chats.resolved',
    ]);
    expect(calcsFor(['chats.new'])).toEqual([]);
  });

  it('is unknown without both figures or over zero', () => {
    expect(calcValue('percent', 1, 3)).toBe(33.3);
    expect(calcValue('minus', 2, 5)).toBe(-3);
    expect(calcValue('divide', 2, 0)).toBeNull();
    expect(calcValue('plus', null, 5)).toBeNull();
    expect(calcAdds({ op: 'minus', a: 'sales.revenue', b: 'ads.spend', only: true })).toBe(true);
    expect(calcAdds({ op: 'divide', a: 'sales.revenue', b: 'ads.spend', only: true })).toBe(false);
  });
});

describe('lines over a chart', () => {
  const data = (values: (number | null)[], additive = true, total: number | null = null): VizData => ({
    time: true, totals: [total], columns: [{ key: 'a', name: 'A', unit: additive ? 'count' : 'duration', color: 'red', additive }],
    rows: values.map((v, i) => ({ key: String(i), label: String(i), values: [v] })),
  });
  const at = (d: VizData, kind: Parameters<typeof linesOf>[1][number]) => linesOf(d, [kind])[0]?.values[0];

  it('leaves out points with nothing to measure', () => {
    const d = data([1, null, 3, 8]);
    expect([at(d, 'average'), at(d, 'median'), at(d, 'highest'), at(d, 'lowest')]).toEqual([4, 3, 8, 1]);
  });

  it('averages the points of a count that does not add up', () => {
    const days = data([20, 25, 30], false, 60);
    expect(at({ ...days, columns: [{ ...days.columns[0], unit: 'count' }] }, 'average')).toBe(25);
  });

  it('takes the average of a median from the whole period', () => {
    expect(at(data([10, 30], false, 12), 'average')).toBe(12);
    expect(linesOf(data([10, 30], false, null), ['average'])).toEqual([]);
  });

  it('walks the trend through the points', () => {
    expect(linesOf(data([1, 2, null, 4]), ['trend'])[0].values.map((v) => Math.round(v))).toEqual([1, 2, 3, 4]);
    expect(linesOf(data([1]), ['trend'])).toEqual([]);
  });
});
