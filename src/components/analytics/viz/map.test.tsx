import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { VizData } from '@/lib/analytics/viz';
import IndiaMap from './map';
import type { VizProps } from './props';

const { keys } = vi.hoisted(() => ({ keys: [] as string[] }));

// Nothing has a width without a browser.
vi.mock('@/components/analytics/insights/charts', async (original) => ({
  ...(await original<typeof import('@/components/analytics/insights/charts')>()),
  useWidth: () => [{ current: null }, 600],
}));
// Nor key presses: each pass of the render takes the next one, and React renders again with the mark it moved to.
vi.mock('./parts', async (original) => {
  const parts = await original<typeof import('./parts')>();
  return {
    ...parts,
    useMarks: (...args: Parameters<typeof parts.useMarks>) => {
      const marks = parts.useMarks(...args);
      const key = keys.shift();
      if (key) marks.onKeyDown({ key, preventDefault: () => {} } as unknown as Parameters<typeof marks.onKeyDown>[0]);
      return marks;
    },
  };
});

const data = (...rows: [string, number][]): VizData => ({
  columns: [{ key: 'a', name: 'Sent', unit: 'count', color: 'green', additive: true }],
  rows: rows.map(([name, value]) => ({ key: name, label: name, values: [value] })),
  time: false,
  totals: [rows.reduce((sum, [, value]) => sum + value, 0)],
});
const orders = data(['Tamil Nadu', 3], ['Kerala', 1], ['Tamilnadu', 2], ['Dubai', 4]);
const render = (d: VizData, extra: Partial<VizProps> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}>
    <IndiaMap label="Chart" data={d} format={(v) => (v == null ? 'none' : `n${v}`)} {...extra} />
  </NextIntlClientProvider>,
);
const press = (...pressed: string[]) => {
  const onPick = vi.fn();
  keys.push(...pressed);
  return { html: render(orders, { onPick }), onPick };
};

describe('map of India', () => {
  it('names the states, with two spellings added up, and what is not on the map', () => {
    const html = render(orders);
    expect(html).toContain('aria-label="Chart: Tamil Nadu n5, Kerala n1, Dubai n4"');
    expect(html).toContain('Not shown on the map: Dubai n4');
  });

  it('opens a state with the arrow keys and Enter, under all its spellings', () => {
    expect(press('ArrowRight', 'Enter').onPick).toHaveBeenCalledWith('Tamil Nadu', ['Tamilnadu']);
    expect(press('ArrowRight', 'ArrowRight', 'Enter').onPick).toHaveBeenCalledWith('Kerala', []);
  });

  it('does not open a state without figures', () => {
    const { html, onPick } = press('ArrowRight', 'ArrowRight', 'ArrowRight', 'Enter');
    expect(html).toContain('Andaman and Nicobar Islands: Sent none');
    expect(onPick).not.toHaveBeenCalled();
  });

  it('says so when no figure belongs to an Indian state', () => {
    const html = render(data(['Dubai', 4]));
    expect(html).toContain('role="status"');
    expect(html).toContain('None of these figures belong to a state of India.');
  });

  it('credits the map and its license', () => {
    const html = render(orders);
    expect(html).toContain('href="https://github.com/datameet/maps"');
    expect(html).toContain('href="https://creativecommons.org/licenses/by/4.0/"');
  });
});
