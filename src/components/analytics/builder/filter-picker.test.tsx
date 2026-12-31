// The filter chips and the list of values behind them. The popover is plain markup here, so what it holds can be read while it is closed.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { filtersFor, MAX_FILTER_KEYS, type GroupId } from '@/lib/analytics/explore/catalogue';
import type { CardFilter } from '@/lib/analytics/explore/dashboard';
import type { ExploreQuery } from '@/lib/analytics/explore/types';

const h = vi.hoisted(() => ({ asked: [] as { queries: unknown[]; enabled?: boolean }[], answers: {} as Record<string, unknown>, error: false }));

vi.mock('@/components/ui/popover', () => {
  type Props = { children?: React.ReactNode; render?: React.ReactElement; id?: string };
  const Plain = ({ children }: Props) => <div>{children}</div>;
  return {
    Popover: Plain, PopoverTitle: Plain,
    PopoverContent: ({ children }: Props) => <div data-popover="">{children}</div>,
    PopoverTrigger: ({ children, render }: Props) => (render ? React.cloneElement(render, {}, children) : <button data-chip="">{children}</button>),
  };
});
vi.mock('./words', () => ({
  useExploreWords: () => ({ group: (g: string) => `group ${g}`, value: (_: string, row: { key: string; name?: string }) => ({ label: row.name ?? row.key, long: row.name ?? row.key }) }),
}));
vi.mock('./use-explore', () => ({
  useExplore: (queries: unknown[], options?: { enabled?: boolean }) => {
    h.asked.push({ queries, enabled: options?.enabled });
    return { answers: h.answers, range: null, loading: false, refreshing: false, error: h.error, updatedAt: null, retry: () => {} };
  },
}));

import { FilterPicker, optionsOf, ValueList, withValues } from './filter-picker';

const F = 'Analytics.builder.filters';
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} timeZone="UTC" onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>,
);
const v = (...keys: string[]) => keys.map((key) => ({ key, name: key }));
const picker = (value: CardFilter[], groups: GroupId[] = filtersFor(['chats.new'], 'time')) =>
  render(<FilterPicker value={value} groups={groups} measureFor={() => 'chats.new'} onChange={() => {}} label="Filters" />);
const list = (group: GroupId, chosen: CardFilter['values'] = []) =>
  render(<ValueList group={group} measure="chats.new" chosen={chosen} onChange={() => {}} onDone={() => {}} />);
const answer = (patch: object = {}) => ({ values: { id: 'values', status: 'ok', rows: [], more: false, ...patch } });
const count = (html: string, part: string) => html.split(part).length - 1;

beforeEach(() => Object.assign(h, { asked: [], answers: {}, error: false }));

describe('filters', () => {
  it('keep their place when changed, go to the place asked for when new, and are gone without values', () => {
    const filters: CardFilter[] = [{ group: 'channel', values: v('whatsapp'), from: 'card' }, { group: 'label', values: v('a') }];
    expect(withValues(filters, 'channel', 0, v('instagram'))).toEqual([{ group: 'channel', values: v('instagram'), from: 'card' }, filters[1]]);
    expect(withValues(filters, 'member', 2, v('m'))).toEqual([...filters, { group: 'member', values: v('m') }]);
    expect(withValues(filters, 'channel', 0, [])).toEqual([filters[1]]);
    // The last value unticked and another one ticked: the chip is where it was.
    expect(withValues(withValues(filters, 'channel', 0, []), 'channel', 0, v('webchat')).map((f) => f.group)).toEqual(['channel', 'label']);
  });

  it('offer what came back, then the fixed words that did not, then what was chosen before, each once', () => {
    expect(optionsOf('channel', [{ key: 'instagram' }, { key: 'none' }], v('instagram')).map((o) => o.key)).toEqual(['instagram', 'whatsapp', 'webchat']);
    expect(optionsOf('channel', [{ key: 'messenger' }], []).map((o) => o.key)).toContain('messenger');
    expect(optionsOf('label', [{ key: 'a', name: 'A' }], v('gone', 'a'))).toEqual([{ key: 'a', name: 'A' }, { key: 'gone', name: 'gone' }]);
    expect(optionsOf('hour', [], [])).toHaveLength(24);
    expect(optionsOf('weekday', [], []).map((o) => o.key)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
  });
});

describe('the row of chips', () => {
  it('has a chip and a remove button for each filter, and asks for nothing while closed', () => {
    const html = picker([{ group: 'channel', values: v('whatsapp') }, { group: 'label', values: v('a', 'b') }]);
    expect(count(html, 'data-chip=""')).toBe(2);
    expect(count(html, `aria-label="${F}.remove"`)).toBe(2);
    expect(html).toContain(`${F}.add`);
    expect(h.asked).toEqual([]);
  });

  it('offers groupings that are not used yet, and never days', () => {
    const html = picker([{ group: 'channel', values: v('whatsapp') }]).split('data-popover=""')[1];
    for (const g of ['hour', 'weekday', 'member', 'label']) expect(html).toContain(`>group ${g}</button>`);
    for (const g of ['channel', 'time', 'day', 'week', 'month']) expect(html).not.toContain(`>group ${g}</button>`);
  });

  it('shows a picked day, or a grouping these figures do not know, only to be removed', () => {
    const html = picker([{ group: 'day', values: v('2026-12-01') }, { group: 'product', values: v('p') }]);
    expect(html).not.toContain('data-chip=""');
    expect(count(html, `aria-label="${F}.remove"`)).toBe(2);
  });

  it('says when there is no room or nothing left', () => {
    expect(picker((['channel', 'label', 'member', 'hour'] as const).map((group) => ({ group, values: v('x') })))).toContain(`${F}.full`);
    expect(picker([{ group: 'channel', values: v('x') }], ['channel'])).toContain(`${F}.noneLeft`);
  });
});

describe('the values of a grouping', () => {
  it('asks one question for them, but none for hours and weekdays', () => {
    h.answers = answer({ rows: [{ key: 'a', name: 'Urgent' }] });
    expect(list('label')).toContain('Urgent');
    expect(h.asked[0]).toEqual({ enabled: true, queries: [{ id: 'values', measures: ['chats.new'], group: 'label', split: null, channel: null, where: [], outlook: false } satisfies ExploreQuery] });
    h.asked = [];
    expect(count(list('weekday'), 'role="checkbox"')).toBe(7);
    expect(h.asked).toEqual([{ queries: [], enabled: false }]);
  });

  it('has a search only when the list is long', () => {
    expect(list('weekday')).not.toContain(`${F}.search`);
    expect(list('hour')).toContain(`${F}.search`);
  });

  it('greys the rest once it is full, never the chosen ones', () => {
    const html = list('hour', v(...Array.from({ length: MAX_FILTER_KEYS }, (_, i) => String(i).padStart(2, '0'))));
    expect(html).toContain(`${F}.valuesFull`);
    expect(count(html, 'aria-checked="true"')).toBe(MAX_FILTER_KEYS);
    expect(count(html, 'aria-disabled="true"')).toBe(24 - MAX_FILTER_KEYS);
  });

  it('says why there is no list', () => {
    expect(list('label')).not.toContain(`${F}.empty`);
    h.answers = answer();
    expect(list('label')).toContain(`${F}.empty`);
    for (const status of ['role', 'locked', 'off']) {
      h.answers = answer({ status });
      expect(list('label')).toContain(`Analytics.builder.card.${status}`);
    }
    Object.assign(h, { answers: {}, error: true });
    expect(list('label')).toContain('Analytics.loadFailed');
  });
});
