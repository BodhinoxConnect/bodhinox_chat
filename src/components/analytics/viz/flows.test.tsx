import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { VizData, VizUnit } from '@/lib/analytics/viz';
import {
  axisNames, comboPlots, fitTexts, niceRange, ranked, ribbonLayout, ticksOf, VizCombo, VizRibbon, VizStackedBars, VizWaterfall, waterfallLayout, waterfallSteps,
} from './flows';
import type { VizProps } from './props';

const W = 230, H = 96;

// Nothing has a width without a browser: the charts are drawn as wide as the narrowest card.
vi.mock('@/components/analytics/insights/charts', async (original) => ({
  ...(await original<typeof import('@/components/analytics/insights/charts')>()),
  useWidth: () => [{ current: null }, 230],
}));

const COLORS = ['green', 'blue', 'orange'];
const data = (rows: (number | null)[][], over: Partial<VizData> = {}, units: VizUnit[] = []): VizData => ({
  columns: (rows[0] ?? [null]).map((_, i) => ({ key: `c${i}`, name: `Figure ${i + 1}`, unit: units[i] ?? 'count', color: COLORS[i], additive: true })),
  rows: rows.map((values, i) => ({ key: `r${i}`, label: `Row ${i + 1}`, values })),
  time: true,
  totals: (rows[0] ?? [null]).map((_, c) => (rows.every((r) => r[c] == null) ? null : rows.reduce((sum, r) => sum + (r[c] ?? 0), 0))),
  ...over,
});
const render = (Chart: (props: VizProps) => React.ReactNode, d: VizData, over: Partial<VizProps> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}>
    <Chart label="Chart" data={d} height={H} values format={(v) => (v == null ? 'none' : `n${v}`)} {...over} />
  </NextIntlClientProvider>,
);
const count = (html: string, part: string) => html.split(part).length - 1;
const many = (n: number, columns: number) => Array.from({ length: n }, (_, i) => Array.from({ length: columns }, (_, c) => ((i * 7 + c * 5) % 11) * 100));

const inside = (boxes: { x: number; y: number; w: number; h: number }[]) => {
  for (const b of boxes) {
    expect(Object.values(b).every(Number.isFinite)).toBe(true);
    expect(Math.min(b.x, b.y, b.w, b.h)).toBeGreaterThanOrEqual(0);
    expect(b.x + b.w).toBeLessThanOrEqual(W);
    expect(b.y + b.h).toBeLessThanOrEqual(H);
  }
};

describe('axis with values below zero', () => {
  it('holds every value and has zero as a step', () => {
    expect(niceRange([3, 8], 'count')).toEqual({ min: 0, max: 8, step: 2 });
    expect(niceRange([-100, 100], 'count')).toEqual({ min: -100, max: 100, step: 50 });
    expect(niceRange([-30, null], 'count')).toEqual({ min: -30, max: 0, step: 10 });
    for (const unit of ['count', 'money', 'duration', 'percent', 'ratio'] as const) {
      for (const values of [[], [null], [0], [0.3], [-0.3, 0.1], [5_000_000], [-7_000, 90_000]]) {
        const { min, max, step } = niceRange(values, unit);
        expect(max).toBeGreaterThan(min);
        expect(min).toBeLessThanOrEqual(Math.min(0, ...values.map((v) => v ?? 0)));
        expect(max).toBeGreaterThanOrEqual(Math.max(0, ...values.map((v) => v ?? 0)) - step * 1e-6);
      }
    }
  });

  it('writes fewer steps in a low plot, and the far end when there is room for one', () => {
    const range = { min: 0, max: 8, step: 2 };
    expect(ticksOf(range, 160)).toEqual([0, 2, 4, 6, 8]);
    expect(ticksOf(range, 30)).toEqual([0, 4, 8]);
    expect(ticksOf(range, 8)).toEqual([8]);
    expect(ticksOf({ min: -8, max: 0, step: 2 }, 8)).toEqual([-8]);
    expect(ticksOf({ min: -4, max: 8, step: 4 }, 160)).toEqual([-4, 0, 4, 8]);
  });
});

describe('columns with lines', () => {
  it('gives every unit a plot of its own, one under the other', () => {
    expect(comboPlots(['money', 'count', 'money'], 220).map((p) => p.columns)).toEqual([[0, 2], [1]]);
    for (const units of [['money'], ['money', 'count'], ['money', 'count', 'percent', 'ratio']] as VizUnit[][]) {
      for (const height of [H, 140, 320]) {
        let last = 0;
        for (const p of comboPlots(units, height)) {
          expect(p.top).toBeGreaterThanOrEqual(last);
          expect(p.height).toBeGreaterThan(5);
          last = p.top + p.height;
        }
        expect(last).toBeLessThanOrEqual(height - 22 + 1e-6);
      }
    }
  });

  it('names the plots under the first where there is room', () => {
    expect(comboPlots(['money', 'count'], H).map((p) => p.named)).toEqual([false, true]);
    expect(comboPlots(['money', 'count', 'percent', 'ratio'], H).some((p) => p.named)).toBe(false);
  });

  it('hangs a negative column from the zero line and draws the target', () => {
    const html = render(VizCombo, data([[4, 1], [-4, 2]], {}, ['count', 'percent']), { target: 3, height: 260 });
    expect(count(html, 'class="viz-grow-y"')).toBe(2);
    expect(count(html, 'transform-origin:top')).toBe(1);
    expect(html).toContain('Target n3');
  });
});

describe('waterfall', () => {
  it('starts each bar where the one before ended', () => {
    expect(waterfallSteps([5, -2, null, 4])).toEqual([{ from: 0, to: 5 }, { from: 5, to: 3 }, { from: 3, to: 3 }, { from: 3, to: 7 }]);
  });

  it('stays inside the smallest card', () => {
    for (const values of [[5], [5, -9, 2], [-5, -5], [null, 3, 0], [1, 100_000], many(90, 1).map((r) => r[0])]) {
      const total = values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
      const { bars } = waterfallLayout(values, total, W, H, 'count');
      expect(bars).toHaveLength(values.length + 1);
      inside(bars);
    }
  });

  it('ends with the total of the whole period, and names it', () => {
    const html = render(VizWaterfall, data([[5], [-2], [null]], { totals: [40] }));
    // Two amounts and the total: a row with nothing measured has no bar.
    expect(count(html, 'data-bar')).toBe(3);
    expect(count(html, 'data-link')).toBe(3);
    expect(html).toContain('>n40<');
    expect(html).toContain('>Total</text>');
  });
});

describe('ribbons', () => {
  it('puts the largest part on top; equal parts keep their order', () => {
    expect(ranked([2, 9, null, 0, 2, -1])).toEqual([1, 0, 4]);
    const { nodes } = ribbonLayout([[1, 5], [6, 2]], 2, W, H, 'count');
    const top = (row: number) => nodes.filter((b) => b.row === row).sort((a, b) => a.y - b.y)[0].col;
    expect([top(0), top(1)]).toEqual([1, 0]);
  });

  it('joins a part only between points that both have it', () => {
    const { ribbons } = ribbonLayout([[1, 5], [6, 0], [2, 3]], 2, W, H, 'count');
    expect(ribbons.map((d) => count(d, 'M'))).toEqual([2, 0]);
  });

  it('stays inside the smallest card, with ribbons between many points', () => {
    for (const rows of [[[3, 1]], [[null, null], [1, 2]], [[2, 2], [2, 2]], many(90, 3)]) {
      const { nodes, ribbons } = ribbonLayout(rows, rows[0].length, W, H, 'count');
      inside(nodes);
      expect(ribbons.join('')).not.toContain('NaN');
    }
    expect(ribbonLayout(many(90, 3), 3, W, H, 'count').ribbons.every(Boolean)).toBe(true);
  });
});

describe('texts', () => {
  it('thins out dates and cuts names to their room', () => {
    const dates = Array.from({ length: 30 }, (_, i) => `${i + 1} Jan`);
    const shown = axisNames(dates, W, true);
    expect(shown.length).toBeLessThan(5);
    expect(shown.every((l) => dates.includes(l.text) && l.x + l.text.length * 3.5 <= W)).toBe(true);
    expect(axisNames(['A very long name', 'Another long name'], W, false).every((l) => l.text.endsWith('…'))).toBe(true);
  });

  it('always names the last mark when asked to', () => {
    for (const n of [1, 4, 5, 6, 30]) {
      const labels = [...Array.from({ length: n }, (_, i) => `Customer ${i}`), 'Total'];
      const shown = axisNames(labels, W, false, true);
      expect(shown.at(-1)?.text).toBe('Total');
      shown.slice(1).forEach((l, i) => expect(l.x - l.text.length * 3.5).toBeGreaterThan(shown[i].x + shown[i].text.length * 3.5));
    }
  });

  it('drops texts that would touch another one or leave the plot', () => {
    const area = { x: 0, y: 0, w: 100, h: 50 };
    const at = (x: number, y: number) => ({ x, y, text: 'n10' });
    expect(fitTexts([at(20, 20), at(30, 22), at(60, 20), at(95, 20), at(50, 5)], area)).toEqual([at(20, 20), at(60, 20)]);
    expect(fitTexts([at(20, 20)], area, [{ x: 0, y: 5, w: 30, h: 12 }])).toEqual([]);
  });
});

describe('the four types', () => {
  const charts = { VizCombo, VizStackedBars, VizWaterfall, VizRibbon };

  it.each(Object.entries(charts))('%s draws one, some and many rows without NaN, as one tab stop', (_, Chart) => {
    for (const rows of [[[3, 1]], [[1, 2], [null, 4], [0, 0]], many(50, 3)]) {
      for (const share of [false, true]) {
        const html = render(Chart, data(rows), { share, onPick: () => {} });
        expect(html).not.toMatch(/NaN|Infinity|undefined/);
        expect(count(html, 'tabindex="0"')).toBe(1);
      }
    }
  });

  it.each(Object.entries(charts))('%s says so when there is nothing to show', (_, Chart) => {
    for (const d of [data([]), data([[null, null]]), data([[0, 0], [0, 0]])]) {
      const html = render(Chart, d);
      expect(html).toContain('role="status"');
      expect(html).toContain('Nothing to show yet');
    }
  });
});

describe('stacked bars', () => {
  it('compares lengths, or fills every bar', () => {
    const d = data([[6, 2], [1, 1]]);
    expect(render(VizStackedBars, d)).toContain('width:25%');
    const whole = render(VizStackedBars, d, { share: true });
    expect(count(whole, 'width:100%')).toBe(2);
    expect(whole).toContain('>75%<');
    // The row's own total, at the end of its name.
    expect(whole).toContain('>n8<');
  });

  it('shows eight and offers the rest', () => {
    const html = render(VizStackedBars, data(many(12, 2)));
    expect(html).toContain('Show all 12');
    expect(html).toContain('>Row 8<');
    expect(html).not.toContain('>Row 9<');
  });
});
