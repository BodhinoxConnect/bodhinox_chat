import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import { Block } from './block';
import { biggestDrop, FunnelSteps, type FunnelStep } from './funnel-steps';
import { MetricStrip } from './metric-strip';
import { ShareBar } from './share-bar';
import { Sparkline } from './sparkline';
import { levels, WeekHourGrid } from './week-hour-grid';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>,
);
const n = (v: number) => String(v);
const week = <T,>(value: T) => Array.from({ length: 7 }, () => Array<T>(24).fill(value));

const steps = (sent: number): FunnelStep[] => [
  { key: 'sent', name: 'Sent', value: sent, kind: 'step' },
  { key: 'delivered', name: 'Delivered', value: sent - 10, kind: 'step' },
  { key: 'read', name: 'Read', value: sent - 50, kind: 'step' },
  { key: 'replied', name: 'Replied', value: 1, kind: 'outcome', of: '1% of delivered' },
  { key: 'ordered', name: 'Ordered', value: null, kind: 'outcome', of: 'hidden' },
];

describe('analytics kit', () => {
  it('shows figures as plain text with the change in words, not only colour', () => {
    const html = render(<MetricStrip items={[
      { key: 'a', label: 'New', value: '12', delta: { text: '+5%', tone: 'good', dir: 'up' } },
      { key: 'b', label: 'Ring', value: '9s', delta: { text: 'Median 7s', tone: 'neutral' }, href: '/x' },
    ]} />);
    expect(html).toContain('>New<');
    expect(html).toContain('>12<');
    expect(html).toContain('>+5%<');
    expect(html.match(/higher than the period before/g)).toHaveLength(1);
    expect(html).toContain('>Median 7s<');
    expect(html).toContain('href="/x"');
    expect(html).not.toContain('role="radio"');
  });

  it('is a radio group with one tab stop when a figure can be picked', () => {
    const items = ['a', 'b', 'c'].map((key) => ({ key, label: key, value: key }));
    const html = render(<MetricStrip label="Pick" items={items} selected="b" onSelect={() => {}} />);
    expect(html).toContain('role="radiogroup" aria-label="Pick"');
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  });

  it('marks the biggest drop only between nested steps and only from 100', () => {
    expect(biggestDrop(steps(100))).toBe(2);
    expect(biggestDrop(steps(99))).toBe(-1);
    const html = render(<FunnelSteps label="F" steps={steps(100)} format={n} />);
    expect(html.match(/Biggest drop/g)).toHaveLength(1);
    expect(html).toContain('90% continued, 10 dropped');
    expect(html).toContain('>1% of delivered<');
    expect(html).not.toContain('hidden<');
  });

  it('shows a rate out of the step\'s own whole when it covers only part of the first step', () => {
    const [sent] = steps(1000);
    const ordered: FunnelStep = { key: 'ordered', name: 'Ordered', value: 20, kind: 'outcome', whole: 200 };
    const html = render(<FunnelSteps label="F" steps={[sent, ordered]} format={n} mode="rates" />);
    expect(html).toContain('>10%<');
    expect(html).not.toContain('>2%<');
  });

  it('names every part of a share bar with its number and share', () => {
    const parts = [{ key: 'w', name: 'WhatsApp', value: 3, color: 'green' }, { key: 'i', name: 'Instagram', value: 1, color: 'purple' }];
    const html = render(<ShareBar label="Channels" parts={parts} format={n} picked="w" onPick={() => {}} />);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain('>75%<');
    expect(render(<ShareBar label="Channels" parts={parts.map((p) => ({ ...p, value: 0 }))} format={n} />)).not.toContain('<button');
  });

  it('is a week grid with one tab stop that leaves hours with too few replies blank', () => {
    const values = week<number | null>(null), counts = week(0);
    values[0][9] = 60; counts[0][9] = 3;
    values[1][9] = 900; counts[1][9] = 2;
    const html = render(<WeekHourGrid label="Reply" values={values} counts={counts} format={(v) => `${v}s`} dayLabel={(d, long) => `${long ? 'Day' : 'D'}${d}`} hourLabel={(h) => `${h}h`} />);
    expect(html).toContain('role="grid"');
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Day0, 9h: 60s"');
    expect(html).toContain('aria-label="Day1, 9h: Too few replies"');
    expect(html).not.toContain('900s');
  });

  it('shades by rank, so one extreme hour leaves the others visible', () => {
    const level = levels([[1, 2, 3, 4, 100_000, null, 0]]);
    expect([null, 0, 1, 2, 3, 4, 100_000].map(level)).toEqual([0, 0, 1, 2, 3, 4, 5]);
  });

  it('keeps the old figures while new ones load, and offers them as a table', () => {
    const html = render(<Block title="Chart" refreshing table={<p>rows</p>}><p>chart</p></Block>);
    expect(html).toContain('<section aria-label="Chart"');
    expect(html).toContain('data-refreshing="true"');
    expect(html).toContain('>chart<');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('>rows<');
    expect(render(<Block title="Chart" loading><p>chart</p></Block>)).toContain('animate-pulse');
    expect(render(<Block title="Chart" error><p>chart</p></Block>)).toContain('role="alert"');
  });

  it('draws a sparkline as decoration, and nothing for a single point', () => {
    expect(render(<Sparkline values={[1, null, 3, 2]} />)).toMatch(/^<svg aria-hidden="true"/);
    expect(render(<Sparkline values={[1]} />)).not.toContain('<svg');
  });
});
