// R10: on a 320 px phone the "Open leads value" figure (e.g. ₹12,34,567) wrapped
// mid-number. The figure now stays on one line and its type shrinks to the card.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DollarSign } from 'lucide-react';
import { describe, expect, it } from 'vitest';

import { MetricCard, VALUE_CLASS } from './metric-card';

const render = (value: string) =>
  renderToStaticMarkup(<MetricCard title="Open Leads Value" value={value} icon={DollarSign} subtitle="3 open leads" />);

describe('MetricCard value', () => {
  it('never breaks inside a number', () => {
    expect(VALUE_CLASS).toContain('whitespace-nowrap');
    expect(VALUE_CLASS).not.toContain('overflow-wrap');
    expect(VALUE_CLASS).not.toMatch(/break-(all|words)/);
  });

  it('sizes the type from the card width and the value length, capped at the old sizes', () => {
    const html = render('₹12,34,567');
    // The card is the size container the type is measured against.
    expect(html).toMatch(/class="@container [^"]*"/);
    expect(html).toContain('--chars:10');
    expect(VALUE_CLASS).toContain('text-[clamp(0.75rem,calc(100cqi/(var(--chars)*0.62)),1.25rem)]');
    expect(VALUE_CLASS).toContain('sm:text-[clamp(0.75rem,calc(100cqi/(var(--chars)*0.62)),1.5rem)]');
  });

  it('keeps the whole figure readable on hover even in the rare case it is clipped', () => {
    expect(render('₹1,00,00,00,000')).toContain('title="₹1,00,00,00,000"');
  });
});
