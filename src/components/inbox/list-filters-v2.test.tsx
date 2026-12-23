// v3.0-b: the chat list offers the extra filters and the Blocked view only while the server has them on, the picker
// shows a category's own panel, and a half-typed date never reaches the list.
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({}) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));
// Menus and popovers drawn open: their contents are what is tested.
const { open } = vi.hoisted(() => ({ open: ({ children }: { children?: unknown }) => children as never }));
vi.mock('@/components/ui/popover', () => ({ Popover: open, PopoverTrigger: open, PopoverContent: open }));
vi.mock('@/components/ui/dropdown-menu', async (original) => {
  const real = await original<Record<string, unknown>>();
  const item = ({ children, ...props }: { children?: ReactNode; 'data-status-choice'?: string }) => <div data-status-choice={props['data-status-choice']}>{children}</div>;
  return { ...Object.fromEntries(Object.keys(real).map((name) => [name, open])), DropdownMenuItem: item };
});

import en from '../../../messages/en.json';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import type { InboxFeatures } from './inbox-list-api';
import { ConversationList } from './conversation-list';
import { InboxFilterPicker, type FilterCategory } from './inbox-filter-picker';
import { NO_FILTERS_V2, dateRangeLabel, listFilterCategories, listFilterChips, typedDateRange } from './list-filters-v2';

const FIELD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const words = en.Inbox.conversationList as Record<string, unknown>;
const t = ((key: string) => String(words[key])) as unknown as Parameters<typeof listFilterCategories>[0]['t'];
const choices = { campaigns: [{ id: 'c1', name: 'Diwali' }], fields: [{ id: FIELD, name: 'City' }] };
const render = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}>{node}</NextIntlClientProvider>,
);
const list = (features: InboxFeatures | null) => render(
  <ConfirmProvider><ConversationList
    activeConversationId={null} onSelect={() => {}} conversations={[]} onConversationsLoaded={() => {}} onConversationsAppended={() => {}}
    onConversationsChanged={() => {}} features={features} channel="all"
  /></ConfirmProvider>,
);

describe('the inbox list', () => {
  const NEW = ['Last message', 'Who replied last', 'Got any campaign'];
  it('offers no new filter and no Blocked view while the feature is off', () => {
    for (const features of [null, { spam: true, whatsapp_block: false }]) {
      const html = list(features);
      expect(html).toContain('data-status-choice="waiting"');
      for (const word of NEW) expect(html).not.toContain(word);
      expect(html).not.toContain('data-status-choice="blocked"');
    }
  });
  it('offers them while it is on', () => {
    const html = list({ spam: false, whatsapp_block: false, filters_v2: true });
    expect(html).toContain('data-status-choice="blocked"');
    expect(html).toContain('Last message');
    expect(html).toContain('Who replied last');
  });
});

describe('filter categories', () => {
  const build = (over: object = {}, fields = choices.fields, on = true) =>
    listFilterCategories({ on, value: { ...NO_FILTERS_V2, ...over }, choices: { ...choices, fields }, t, onChange: () => {} });
  it('has four, the custom field only when the workspace has one, and none when off', () => {
    expect(build().map((c) => c.id)).toEqual(['lastMessage', 'lastReplyBy', 'campaign', 'customField']);
    expect(build({}, []).map((c) => c.id)).toEqual(['lastMessage', 'lastReplyBy', 'campaign']);
    expect(build({}, choices.fields, false)).toEqual([]);
  });
  it('marks what is picked and passes on a choice', () => {
    const onChange = vi.fn();
    const [dates, last, campaign] = listFilterCategories({ on: true, value: { ...NO_FILTERS_V2, lastFrom: '2027-03-01', campaign: 'c1' }, choices, t, onChange });
    expect(dates.activeCount).toBe(1);
    expect(campaign.options.filter((o) => o.selected).map((o) => o.label)).toEqual(['Diwali']);
    last.options.find((o) => o.id === 'team')!.onSelect();
    campaign.options[0].onSelect();
    expect(onChange.mock.calls).toEqual([[{ lastReplyBy: 'team' }], [{ campaign: null }]]);
  });
  it('gives one chip per filter, a date range counting once', () => {
    const value = { lastFrom: '2027-03-01', lastTo: '2027-03-07', campaign: 'any', customField: { id: FIELD, op: 'is' as const, value: 'Pune' }, lastReplyBy: 'team' as const };
    expect(listFilterChips({ value, choices, t }).map((c) => c.label)).toEqual(['1 Mar – 7 Mar', 'Team', 'Got any campaign', 'City: Pune']);
    expect(listFilterChips({ value: NO_FILTERS_V2, choices, t })).toEqual([]);
    expect(dateRangeLabel('2027-03-01', null)).toBe('1 Mar –');
    expect(dateRangeLabel(null, '2027-03-07')).toBe('– 7 Mar');
    expect(dateRangeLabel('2027-03-01', '2027-03-01')).toBe('1 Mar');
  });
  it('waits for a finished date, and puts the range the right way round', () => {
    for (const typing of ['20261-03-01', '0002-03-01', '0202-03-01', '1999-12-31']) {
      expect(typedDateRange(typing, ''), typing).toBeNull();
      expect(typedDateRange('2027-03-01', typing), typing).toBeNull();
    }
    expect(typedDateRange('2027-03-07', '2027-03-01')).toEqual({ lastFrom: '2027-03-01', lastTo: '2027-03-07' });
    expect(typedDateRange('2027-03-01', '')).toEqual({ lastFrom: '2027-03-01', lastTo: null });
    expect(typedDateRange('', '')).toEqual({ lastFrom: null, lastTo: null });
  });
  it('a date that is not one never breaks the list', () => {
    expect(dateRangeLabel('20261-03-01', '2027-03-07')).toBe('– 7 Mar');
    expect(() => listFilterChips({ value: { ...NO_FILTERS_V2, lastFrom: '20261-03-01' }, choices, t })).not.toThrow();
  });
});

describe('InboxFilterPicker', () => {
  const option = (id: string, selected: boolean) => ({ id, label: `option ${id}`, selected, onSelect: () => {} });
  const picker = (category: Partial<FilterCategory>) =>
    render(<InboxFilterPicker activeCount={0} categories={[{ id: 'x', label: 'Category', icon: null, options: [option('a', true), option('b', true)], ...category }]} />);
  it('shows a category\'s panel in place of its options, with its own count', () => {
    const html = picker({ panel: <p>my panel</p>, activeCount: 7 });
    expect(html).toContain('my panel');
    expect(html).not.toContain('option a');
    expect(html).toMatch(/tabular-nums">7</);
  });
  it('keeps the options and their count without one', () => {
    const html = picker({});
    expect(html).toContain('option a');
    expect(html).toMatch(/tabular-nums">2</);
  });
});
