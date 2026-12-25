import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import type { VizData } from '@/lib/analytics/viz';
import { gaugeEnd, slicePath, squarify, VizFunnel, VizGauge, VizPie, VizRadar, VizTreemap } from './parts';
import type { VizProps } from './props';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>,
);
const data = (values: (number | null)[]): VizData => ({
  columns: [{ key: 'c', name: 'Sent', unit: 'count', color: 'blue', additive: true }],
  rows: values.map((v, i) => ({ key: `r${i}`, label: `Row ${i}`, values: [v] })),
  time: false,
  totals: [values.every((v) => v == null) ? null : values.reduce<number>((a, v) => a + (v ?? 0), 0)],
});
const props = (values: (number | null)[]): VizProps => ({ label: 'Chart', data: data(values), format: (v) => (v == null ? 'none' : String(v)) });
const all = (values: (number | null)[]) => [
  <VizPie key="p" hole={false} {...props(values)} />,
  <VizPie key="d" hole {...props(values)} />,
  <VizTreemap key="t" {...props(values)} />,
  <VizFunnel key="f" {...props(values)} />,
  <VizRadar key="r" {...props(values)} />,
  <VizGauge key="g" {...props(values)} />,
];

describe('charts of parts', () => {
  it('renders each as one tab stop that names its figures', () => {
    for (const chart of all([3, 1, 2])) {
      const html = render(chart);
      expect(html.match(/tabindex="0"/g)).toHaveLength(1);
      expect(html).toContain('aria-label="Chart: ');
      expect(html).not.toContain('NaN');
    }
  });

  it('never draws a missing value as zero', () => {
    expect(render(<VizPie hole={false} {...props([3, null])} />)).toContain('>none<');
    expect(render(<VizFunnel {...props([3, null])} />)).toContain('>none<');
    expect(render(<VizGauge {...props([null])} />)).toContain('Sent none');
  });

  it('shows a calm line, never NaN, when there is nothing', () => {
    for (const values of [[0, 0, 0], []]) {
      for (const chart of all(values)) expect(render(chart)).not.toContain('NaN');
      for (const chart of all(values).slice(0, 5)) expect(render(chart)).not.toContain('tabindex');
    }
  });

  it('takes one row', () => {
    expect(render(<VizPie hole {...props([5])} />)).toContain('>100%<');
    expect(slicePath(50, 40, 0, 0, 2 * Math.PI).match(/A/g)).toHaveLength(2);
  });

  it('says the true share of a target that was passed', () => {
    expect(render(<VizGauge {...props([750])} target={500} />)).toContain('150% of target');
    expect(gaugeEnd(750, null, 500, 'count')).toBe(500);
    expect(gaugeEnd(3, 90, null, 'count')).toBe(200);
  });

  it('fills the whole box with areas in proportion', () => {
    const rects = squarify([6, 3, 2, 1], 300, 200);
    expect(rects.map((r) => Math.round(r.w * r.h))).toEqual([30000, 15000, 10000, 5000]);
    for (const r of rects) expect(r.x + r.w <= 300.01 && r.y + r.h <= 200.01).toBe(true);
  });
});
