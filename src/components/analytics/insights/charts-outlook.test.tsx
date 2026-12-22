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

import { XYChart } from './charts';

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
    const crowded = render({ valued: true, format: (v) => `a very long number, far too wide to sit beside another ${v}` });
    expect(crowded).toMatch(/data-value[^>]*>a very long number, far too wide to sit beside another 8</);
    expect(count(crowded, 'data-value')).toBeLessThan(4);
    for (const type of ['line', 'bars'] as const) {
      const none = render({ valued: false, type });
      expect(none).not.toContain('data-value');
      expect(count(none, '>n8<')).toBe(1); // the axis only
    }
  });
});
