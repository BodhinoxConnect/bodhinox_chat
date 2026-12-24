import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

// There is no DOM here: give the chart a width (its only state that starts at 0) and the point being read (starts at null).
const state = vi.hoisted(() => ({ active: null as number | null }));
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  const useState = (initial: unknown) => actual.useState(initial === 0 ? 600 : initial === null ? state.active : initial);
  return { ...actual, useState };
});

import { axisTicks, barSpan, BarList, niceMax, placeLabels, sharesOf, XYChart } from './charts';

const messages = {
  Analytics: {
    insights: { chart: { nothing: 'Nothing', roleDescription: 'chart', lineLabel: '{label}, {count} points' } },
    kit: { chart: { before: 'Before', pick: 'Press Enter.', estimate: 'estimate', unusual: 'Outside the usual range', range: '{from} to {to}' } },
  },
};

type Extra = Partial<React.ComponentProps<typeof XYChart>>;
const render = (extra: Extra = {}, active: number | null = null) => {
  state.active = active;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <XYChart label="New chats" labels={['Mon', 'Tue', 'Wed', 'Thu']} format={(v) => `n${v}`}
        series={[{ key: 'a', name: 'New', color: 'green', values: [2, 4, 6, 8], area: true }]} {...extra} />
    </NextIntlClientProvider>,
  );
};
const band = { low: [null, 1, 2, 3], high: [null, 9, 10, 70], label: 'Usual' };
const count = (html: string, find: string) => html.split(find).length - 1;

describe('XYChart outlook', () => {
  it('draws nothing extra without the new props', () => {
    const html = render();
    expect(html).toContain('<svg');
    expect(html).not.toMatch(/data-band|data-estimate|data-mark|data-value|NaN/);
    expect(render({ ahead: 0, marks: [] })).toBe(html);
  });

  it('fills the usual range, fits it on the axis and reads it out', () => {
    const html = render({ band }, 3);
    expect(count(html, 'data-band')).toBe(1);
    expect(html).toContain('>n80<');
    expect(html).toContain('Thu: New n8, Usual n3 to n70');
    expect(html).not.toContain('NaN');
  });

  it('dashes the estimate and says so', () => {
    const html = render({ ahead: 2, onPick: () => {} }, 3);
    expect(count(html, 'data-estimate')).toBe(1);
    expect(html).toContain('Thu (estimate): New n8');
    expect(html).not.toContain('Press Enter.</span>');
    expect(render({ ahead: 2, onPick: () => {} }, 1)).toContain('Press Enter.</span>');
  });

  it('rings the odd points and names them', () => {
    const html = render({ marks: [1] }, 1);
    expect(count(html, 'data-mark')).toBe(1);
    expect(html).toContain('Tue: New n4, Outside the usual range');
  });

  it('writes the values that fit, keeping the highest and the last, or none', () => {
    expect(count(render({ valued: true }), 'data-value')).toBe(4);
    expect(count(render({ valued: true, type: 'bars' }), 'data-value')).toBe(4);
    // Labels at one height run into each other; at different heights they all fit.
    const flat = [{ key: 'a', name: 'New', color: 'green', values: [7, 7, 7, 8] }];
    const crowded = render({ valued: true, series: flat, format: (v) => `a very long number, far too wide to sit beside another ${v}` });
    expect(crowded).toMatch(/data-value[^>]*>a very long number, far too wide to sit beside another 8</);
    expect(count(crowded, 'data-value')).toBeLessThan(4);
    for (const type of ['line', 'bars'] as const) {
      const none = render({ valued: false, type });
      expect(none).not.toContain('data-value');
      expect(count(none, '>n8<')).toBe(1); // the axis only
    }
  });
});

const one = (values: (number | null)[]) => [{ key: 'a', name: 'New', color: 'green', values }];

describe('XYChart lines', () => {
  const level = (key: string, label: string, ...values: number[]) => ({ key, label, values });

  it('draws each line, names it once for a screen reader and fits it on the axis', () => {
    const html = render({ levels: [level('average', 'Average n5', 5, 5, 5, 5), level('trend', 'Trend', 2, 4, 6, 70)] });
    expect(count(html, 'data-level=')).toBe(2);
    expect(count(html, 'data-level-name')).toBe(2);
    expect(html).toMatch(/<p id="[^"]+-levels" class="sr-only">Average n5, Trend<\/p>/);
    expect(html).toContain('>n80<');
    expect(html).not.toContain('NaN');
    expect(render({ levels: [] })).toBe(render());
  });

  it('stops at the last measured point and never opens the axis below zero by itself', () => {
    const d = (html: string) => /data-level="trend" d="([^"]+)"/.exec(html)![1];
    const xs = [...d(render({ ahead: 2, levels: [level('trend', 'Trend', 4, 2)] })).matchAll(/[ML]([\d.]+) /g)].map((m) => Number(m[1]));
    // Four points over 56 to 590: the second stands at 234.
    expect(Math.max(...xs)).toBeCloseTo(234, 0);
    const falls = render({ levels: [level('trend', 'Trend', 6, 3, 0, -3)] });
    expect(falls).not.toContain('>n-');
    // The base line of a chart of 220: 220 - 24.
    expect(d(falls)).toMatch(/ 196\.0$/);
  });

  it('keeps names apart from each other and from the target', () => {
    const label = (y: number, text = 'Average 42') => ({ x: 500, y, text, value: 0, anchor: 'end' as const });
    const taken = [label(100, 'Target 40')];
    const placed = placeLabels([label(102), label(101, 'Median 41'), label(30)], taken, 12, 190);
    expect(placed).toHaveLength(3);
    const ys = [...taken, ...placed].map((l) => l.y).sort((a, b) => a - b);
    ys.slice(1).forEach((y, i) => expect(y - ys[i]).toBeGreaterThanOrEqual(14));
    expect(placed[2].y).toBe(30);
    expect(placeLabels([label(20), label(20)], [], 12, 24)).toHaveLength(1);
  });
});

describe('values below zero', () => {
  it('uses round steps on both sides of zero', () => {
    const nice = (v: number) => niceMax(v);
    expect(axisTicks(0, 37, nice)).toEqual([0, 10, 20, 30, 40]);
    expect(axisTicks(-12, 50, nice)).toEqual([-20, 0, 20, 40, 60]);
    expect(axisTicks(-8, 0, nice)).toEqual([-8, -6, -4, -2, 0]);
  });

  it('hangs bars from a solid zero line', () => {
    const html = render({ type: 'bars', series: one([4, -4, null, 2]) });
    expect(html).toContain('>n-4<');
    expect(count(html, 'transform-origin:top')).toBe(1);
    // Four dashed steps and the solid zero line.
    expect(count(html, 'stroke-dasharray="2 4"')).toBe(4);
    expect(render({ type: 'bars' })).not.toContain('transform-origin');
    for (const area of [true, false]) expect(render({ series: [{ ...one([-1, -5, 3, null])[0], area }] })).not.toContain('NaN');
  });

  it('starts the bars of a list from one zero line', () => {
    expect(barSpan(30, -10, 30)).toEqual({ start: 25, width: 75 });
    expect(barSpan(-10, -10, 30)).toEqual({ start: 0, width: 25 });
    expect(barSpan(5, 0, 10)).toEqual({ start: 0, width: 50 });
    const list = (low?: number) => renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC" onError={() => {}}>
        <BarList label="Profit" low={low} rows={[{ key: 'a', name: 'A', value: 30, text: '30' }, { key: 'b', name: 'B', value: -10, text: '-10' }]} />
      </NextIntlClientProvider>,
    );
    expect(list(-10)).toContain('margin-inline-start:25.0%;width:75.0%');
    expect(list(-10)).toContain('margin-inline-start:0.0%;width:25.0%');
    expect(list()).not.toContain('margin-inline-start');
  });
});

describe('bars of 100%', () => {
  const two = [{ key: 'a', name: 'WhatsApp', color: 'green', values: [30, 0, null, 1] }, { key: 'b', name: 'Instagram', color: 'red', values: [10, 0, null, 0] }];

  it('shares each point out, and leaves one with nothing empty', () => {
    expect(sharesOf(two.map((s) => s.values))).toEqual([[75, null, null, 100], [25, null, null, 0]]);
    expect(sharesOf([])).toEqual([]);
  });

  it('ends the axis at 100%, writes percents and reads both out', () => {
    const extra = { type: 'bars', stacked: true, share: true, series: two } as const;
    const html = render({ ...extra, valued: true }, 0);
    expect(html).toContain('WhatsApp 75% · n30, Instagram 25% · n10');
    expect(html).toMatch(/data-value[^>]*>75%</);
    expect(html).toContain('>100%<');
    expect(html).not.toMatch(/>200%<|NaN/);
    expect(render({ ...extra, share: false })).toBe(render({ type: 'bars', stacked: true, series: two }));
  });
});
