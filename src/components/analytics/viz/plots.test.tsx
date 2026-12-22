import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import type { VizData, VizKind } from '@/lib/analytics/viz';
import { Viz } from './viz';

const render = (kind: VizKind, data: VizData) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}>
    <Viz kind={kind} label="Chart" data={data} format={(v) => (v == null ? 'none' : `n${v}`)} />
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
