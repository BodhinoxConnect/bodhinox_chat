import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import type { VizData, VizKind } from '@/lib/analytics/viz';
import { cellScales, tableStacks, withTotal } from './plots';
import type { VizProps } from './props';
import { Viz } from './viz';

const render = (kind: VizKind, data: VizData, extra: Partial<VizProps> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}>
    <Viz kind={kind} label="Chart" data={data} format={(v) => (v == null ? 'none' : `n${v}`)} {...extra} />
  </NextIntlClientProvider>,
);

const data = (...values: (number | null)[][]): VizData => ({
  columns: [
    { key: 'a', name: 'Sent', unit: 'count', color: 'green', additive: true },
    { key: 'b', name: 'Read', unit: 'count', color: 'blue', additive: true },
  ],
  rows: values.map((v, i) => ({ key: `2026-01-0${i + 5}`, label: `Day ${i + 1}`, values: v })),
  time: true,
  totals: [0, 1].map((c) => (values.every((v) => v[c] == null) ? null : values.reduce((sum, v) => sum + (v[c] ?? 0), 0))),
});

const KINDS: VizKind[] = ['number', 'line', 'area', 'columns', 'stacked', 'bars', 'scatter', 'calendar', 'table'];

describe('dashboard chart types', () => {
  it.each(KINDS)('%s renders many rows, one row and all zeros without NaN', (kind) => {
    for (const d of [data([1, 2], [3, null]), data([5, 6]), data([0, 0], [0, 0])]) {
      const html = render(kind, d);
      expect(html.length).toBeGreaterThan(0);
      expect(html).not.toContain('NaN');
    }
  });

  it.each(KINDS)('%s says so when there is nothing to measure', (kind) => {
    for (const d of [data(), data([null, null])]) expect(render(kind, d)).toContain('role="status"');
  });

  it.each(KINDS)('%s shows an empty line for all zeros, unless zero is the figure', (kind) => {
    const html = render(kind, data([0, 0], [0, 0]));
    if (kind === 'number' || kind === 'table') expect(html).toContain('>n0<');
    else expect(html).toContain('role="status"');
  });

  it('writes totals and never draws null as zero', () => {
    expect(render('number', data([1, null], [2, null]))).toContain('>n3<');
    expect(render('number', data([1, null]))).toContain('>none<');
    const table = render('table', data([1, null]));
    expect(table).toContain('<tfoot');
    expect(table).toContain('>none<');
  });

  it('gives grouped bars one tab stop', () => {
    expect(render('bars', data([1, 2], [3, 4])).match(/tabindex="0"/g)).toHaveLength(1);
  });
});

describe('tables of a dashboard', () => {
  it('adds the total of the parts to rows and footer', () => {
    const d = withTotal(data([1, 2], [3, null], [null, null]), 'All');
    expect(d.columns.map((c) => c.name)).toEqual(['Sent', 'Read', 'All']);
    expect(d.rows.map((r) => r.values)).toEqual([[1, 2, 3], [3, null, 3], [null, null, null]]);
    expect(d.totals).toEqual([4, 2, 6]);
    const html = render('table', data([1, 2], [3, 4]), { split: true });
    expect(html).toContain('>n7<');
    expect(html).toContain('>n10<');
    expect(html.match(/aria-sort/g)).toHaveLength(4);
  });

  it('gives no total to parts that do not add up', () => {
    const d = data([1, 2], [3, 4]);
    d.columns = d.columns.map((c) => ({ ...c, additive: false }));
    expect(render('table', d, { split: true }).match(/aria-sort/g)).toHaveLength(3);
  });

  it('scales a column by itself, and the parts of one figure together', () => {
    const d = data([10, 1], [-5, 2]);
    expect(cellScales(d).map((s, j) => s.part(d.rows[1].values[j]!))).toEqual([0.5, 1]);
    expect(cellScales(d, true).map((s, j) => s.part(d.rows[1].values[j]!))).toEqual([0.5, 0.2]);
    expect(cellScales(d, true)[1].level(1)).toBeLessThan(cellScales(d, true)[0].level(10));
  });

  it('marks values only when asked, never zeros, blanks or totals', () => {
    const d = data([1, 2], [0, null]);
    expect(render('table', d)).not.toContain('data-mark');
    for (const cells of ['bars', 'heat'] as const) expect(render('table', d, { cells, split: true }).split(`data-mark="${cells}"`)).toHaveLength(3);
  });

  it('turns into blocks when the columns do not fit, but scrolls the parts of one figure', () => {
    expect(tableStacks(0, 9)).toBe(false);
    expect([tableStacks(600, 5), tableStacks(700, 5)]).toEqual([true, false]);
    expect([tableStacks(300, 9, true), tableStacks(400, 9, true)]).toEqual([true, false]);
    expect(render('table', data([1, 2]), { split: true })).toContain('overflow-x-auto');
    expect(render('table', data([1, 2]))).not.toContain('overflow-x-auto');
  });
});

describe('figures below zero', () => {
  it.each(KINDS)('%s copes', (kind) => {
    const html = render(kind, data([-3, 2], [1, -4]));
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('role="status"');
  });

  it('starts grouped bars from one zero line', () => {
    const html = render('bars', data([-1, 3]));
    expect(html).toContain('margin-inline-start:0%;width:25%');
    expect(html).toContain('margin-inline-start:25%;width:75%');
  });
});

describe('lines over a time chart', () => {
  it('are drawn over the first figure, not over parts or stacked bars', () => {
    const d = data([1, 2], [3, 4]);
    // The names of the lines stand beside the drawing, which needs a width.
    for (const kind of ['line', 'area', 'columns'] as const) expect(render(kind, d, { lines: ['average', 'trend'] })).toContain('-levels"');
    expect(render('line', d)).not.toContain('-levels"');
    expect(render('line', d, { lines: ['average'], split: true })).not.toContain('-levels"');
    expect(render('stacked', d, { lines: ['average'] })).not.toContain('-levels"');
  });
});
