// Analytics > My dashboards: the start screen, the page of cards, and what one card says and does. Menus are plain markup here,
// so the items of a closed menu can be read and used.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Dashboard, DashboardCard } from '@/lib/analytics/explore/dashboard';
import type { ExploreAnswer } from '@/lib/analytics/explore/types';
import type { VizData } from '@/lib/analytics/viz';

const h = vi.hoisted(() => ({
  role: 'admin', compare: true, dashboards: [] as unknown[], answers: {} as Record<string, unknown>, error: false,
  undo: null as (() => void) | null, saveFailed: false,
  asked: [] as { ids: string[]; compare?: boolean }[],
  picks: [] as { value: string; pick: (value: string) => void }[],
  viz: [] as { kind: string; compare?: boolean; onPick?: (key: string) => void }[],
}));

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: h.role }) }));
vi.mock('@/components/ui/dropdown-menu', () => {
  type Props = { children?: React.ReactNode; disabled?: boolean; value?: string; onValueChange?: (value: string) => void };
  const Plain = ({ children }: Props) => <div>{children}</div>;
  return {
    DropdownMenu: Plain, DropdownMenuContent: Plain, DropdownMenuSub: Plain, DropdownMenuSubContent: Plain, DropdownMenuSubTrigger: Plain,
    DropdownMenuSeparator: () => null,
    DropdownMenuTrigger: ({ children, render }: Props & { render?: React.ReactElement }) => (render ? React.cloneElement(render, {}, children) : <button>{children}</button>),
    DropdownMenuItem: ({ children, disabled }: Props) => <span data-item="" data-off={disabled || undefined}>{children}</span>,
    DropdownMenuRadioGroup: ({ children, value, onValueChange }: Props) => {
      h.picks.push({ value: value!, pick: onValueChange! });
      return <div data-value={value}>{children}</div>;
    },
    DropdownMenuRadioItem: ({ children, value, disabled }: Props) => <span data-item={value} data-off={disabled || undefined}>{children}</span>,
  };
});
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/components/analytics/insights/context', () => ({ useAnalyticsFilters: () => ({ compare: h.compare }) }));
vi.mock('@/components/analytics/insights/point-sheet', () => ({ PointSheet: () => null }));
vi.mock('@/components/analytics/viz/viz', () => ({ Viz: (props: { kind: string; onPick?: (key: string) => void }) => { h.viz.push(props); return <i data-viz={props.kind} />; } }));
vi.mock('./card-editor', () => ({ CardEditor: () => null }));
vi.mock('./words', () => ({
  useExploreWords: () => ({ kind: (k: string) => `kind ${k}`, misfit: (m: string) => `why ${m}`, measure: (m: string) => m, group: (g: string) => g, cardTitle: (c: DashboardCard) => c.measures.join(' + ') }),
  useVizFormat: () => (v: number | null) => String(v),
}));
vi.mock('./to-viz', () => ({
  toCsvRows: () => ({ columns: [], rows: [] }),
  // The columns as asked, the rows as answered.
  toViz: (card: DashboardCard, answer: ExploreAnswer) => ({
    data: { columns: [], rows: answer.rows.map((r) => ({ key: r.key, label: r.name ?? r.key, values: r.values })), time: card.group === 'time', totals: answer.totals, outlook: answer.outlook ?? undefined },
    shape: { time: card.group === 'time', daily: card.group === 'time', rows: answer.rows.length, columns: card.measures.map(() => ({ unit: 'count', additive: true })), split: !!card.split },
  }),
}));
vi.mock('./use-explore', () => ({
  queryOf: (card: DashboardCard) => ({ id: card.id }),
  questionKey: (query: { id: string }) => query.id,
  useExplore: (queries: { id: string }[], options?: { compare?: boolean }) => {
    h.asked.push({ ids: queries.map((q) => q.id), compare: options?.compare });
    return { answers: h.answers, range: null, loading: false, refreshing: false, error: h.error, updatedAt: null, retry: () => {} };
  },
}));
vi.mock('./dashboard-store', () => ({
  useDashboards: () => ({
    ready: true, dashboards: h.dashboards, current: h.dashboards[0] ?? null, undo: h.undo, saveFailed: h.saveFailed,
    select: () => {}, create: () => null, rename: () => {}, duplicate: () => {}, remove: () => {}, setCards: () => {},
  }),
}));

import { newCard, TEMPLATES } from '@/lib/analytics/explore/dashboard-ops';
import { MAX_DASHBOARD_CARDS } from '@/lib/analytics/explore/dashboard';
import { VIZ_KINDS } from '@/lib/analytics/viz';
import { CardView, drawnKind, isQuiet, pointOf, type CardViewProps } from './card-view';
import { DashboardPage, freeName, putBack } from './dashboard-page';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} timeZone="UTC" onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>,
);
const P = 'Analytics.builder.page', C = 'Analytics.builder.card';
const days = newCard('a', { kind: 'line', measures: ['chats.new'], group: 'day' });
const channels = newCard('b', { kind: 'donut', measures: ['chats.new'], group: 'channel', color: 3, limit: 5 });
const answer = (patch: Partial<ExploreAnswer> = {}): ExploreAnswer => ({
  id: 'b', status: 'ok', columns: [], rows: [{ key: 'whatsapp', values: [8] }, { key: 'instagram', values: [4] }], totals: [12],
  previous: null, previousTotals: null, currency: null, otherCurrencies: false, more: false, outlook: null, ...patch,
});
const view = (props: Partial<CardViewProps> = {}) => render(
  <CardView card={channels} answer={answer()} state={{ range: null, loading: false, refreshing: false, error: false, retry: () => {} }} onFill={() => {}}
    onChange={() => {}} onEdit={() => {}} onDuplicate={() => {}} onRemove={() => {}} onMove={() => {}} onPick={() => {}} {...props} />,
);
const board = (cards: DashboardCard[]): Dashboard => ({ id: 'd', name: 'Shop week', cards, updatedAt: '2026-12-01T00:00:00.000Z' });

beforeEach(() => Object.assign(h, { role: 'admin', compare: true, dashboards: [], answers: {}, error: false, undo: null, saveFailed: false, asked: [], picks: [], viz: [] }));

describe('my dashboards page', () => {
  it('starts with every ready dashboard and a blank one, and asks for no figures yet', () => {
    const html = render(<DashboardPage />);
    expect(html).toContain('data-support-area="analytics.custom"');
    for (const { key } of TEMPLATES) expect(html).toContain(`Analytics.builder.templates.${key}.choice`);
    expect(html).toContain(`${P}.savedHere`);
    expect(html).not.toContain(`${P}.add`);
    expect(h.asked).toEqual([]);
  });

  it('asks once for all cards and shows the toolbar', () => {
    h.dashboards = [board([days, channels])];
    h.answers = { a: answer({ id: 'a' }), b: answer() };
    const html = render(<DashboardPage />);
    expect(h.asked).toEqual([{ ids: ['a', 'b'], compare: false }]);
    expect(html).toContain('Shop week');
    for (const key of ['add', 'layout.hint', 'savedHere']) expect(html).toContain(`${P}.${key}`);
    expect(html.match(/data-viz=/g)).toHaveLength(2);
    expect(html).not.toContain(`>${P}.undo<`);
    // Two ways to move and to stretch each chart: with the pointer and with the keyboard.
    expect(html.match(/<button[^>]*data-way="(move|both)"/g)).toHaveLength(4);
  });

  it('says when changes are not saved, when figures are old, and when the dashboard is full', () => {
    h.dashboards = [board(Array.from({ length: MAX_DASHBOARD_CARDS }, (_, i) => ({ ...days, id: `c${i}` })))];
    Object.assign(h, { answers: { c0: answer() }, error: true, saveFailed: true, undo: () => {} });
    const html = render(<DashboardPage />);
    for (const key of ['saveFailed', 'stale', 'full', 'undo']) expect(html).toContain(`${P}.${key}`);
  });

  it('offers the first chart on an empty dashboard', () => {
    h.dashboards = [board([])];
    expect(render(<DashboardPage />)).toContain(`${P}.emptyTitle`);
  });

  it('finds a free name, and puts a removed card back once', () => {
    expect(freeName('Sales', [])).toBe('Sales');
    expect(freeName('Sales', ['Sales', 'Sales 2'])).toBe('Sales 3');
    expect(putBack([channels], days).map((c) => [c.id, c.y])).toEqual([['a', 0], ['b', 36]]);
    expect(putBack([channels], { ...days, x: 8 }).map((c) => [c.id, c.y])).toEqual([['b', 0], ['a', 0]]);
    expect(putBack([days, channels], days)).toHaveLength(2);
    const many = Array.from({ length: MAX_DASHBOARD_CARDS }, (_, i) => ({ ...channels, id: `c${i}` }));
    expect(putBack(many, days)).toBe(many);
  });
});

describe('a card', () => {
  it('lists every chart type, with the reason beside the ones that do not fit', () => {
    const html = view();
    for (const kind of VIZ_KINDS) expect(html).toContain(`data-item="${kind}"`);
    expect(html).toMatch(/data-item="line" data-off="true".*?why needsTime/);
    expect(html).not.toContain('data-item="pie" data-off');
  });

  it('changes the type and keeps every other setting', () => {
    const onChange = vi.fn();
    view({ onChange });
    h.picks.find((p) => p.value === 'donut')!.pick('bars');
    expect(onChange).toHaveBeenCalledWith({ ...channels, kind: 'bars' });
    h.picks.find((p) => p.value === 'm')!.pick('xl');
    expect(onChange).toHaveBeenLastCalledWith({ ...channels, w: 24 });
  });

  it('waits, fails with a retry, and tells why it is closed', () => {
    expect(view({ answer: undefined })).toContain('animate-pulse');
    const state = { range: null, loading: false, refreshing: false, error: true, retry: () => {} };
    expect(view({ answer: undefined, state })).toContain('role="alert"');
    expect(view({ answer: answer({ status: 'error' }) })).toContain('role="alert"');
    expect(view({ answer: answer({ status: 'role' }) })).toContain(`${C}.role`);
    expect(view({ answer: answer({ status: 'off' }) })).toContain(`${C}.off`);
    expect(h.viz).toEqual([]);
  });

  it('sends admins to the plans and others to their admin when the plan leaves the figure out', () => {
    const card = newCard('b', { kind: 'number', measures: ['campaigns.sent'] });
    expect(view({ card, answer: answer({ status: 'locked' }) })).toContain('href="/settings?tab=plan"');
    h.role = 'agent';
    const html = view({ card, answer: answer({ status: 'locked' }) });
    expect(html).not.toContain('/settings');
    expect(html).toContain('Plan.lockedAskAdmin');
  });

  it('says that a period is empty, and draws the nearest type when its own does not fit', () => {
    expect(view({ answer: answer({ rows: [], totals: [0] }) })).toContain(`${C}.empty`);
    // Three groups are needed and two came back.
    const html = view({ card: { ...channels, kind: 'radar' } });
    expect(html).toContain('data-viz="bars"');
    expect(html).toContain(`${C}.shownAs`);
  });

  it('notes unusual days, other currencies and groups that are left out', () => {
    const odd = { key: '2026-12-01', value: 9, low: 1, high: 3 };
    const html = view({ answer: answer({ otherCurrencies: true, more: true, outlook: { band: [], odd: [odd], next: [] } }) });
    for (const key of ['oddDays', 'otherCurrencies', 'more']) expect(html).toContain(`${C}.${key}`);
    expect(view()).not.toContain(`${C}.oddDays`);
  });

  it('opens the chats behind a mark, and nothing for figures without a list', () => {
    const onPick = vi.fn();
    view({ onPick });
    h.viz[0].onPick!('whatsapp');
    expect(onPick).toHaveBeenCalledWith({ metric: 'new', group: 'channel', key: 'whatsapp', title: 'chats.new · whatsapp', channel: null, expected: 8 });
    h.viz = [];
    view({ card: newCard('b', { kind: 'bars', measures: ['sales.orders'], group: 'orderSource' }), onPick });
    expect(h.viz[0].onPick).toBeUndefined();
  });

  it('has no point behind "Other", an empty mark or an unknown row, and expects no count of chats for times', () => {
    const data: VizData = { columns: [], time: false, totals: [], rows: [
      { key: 'x', label: 'X', values: [90, 5] }, { key: 'none', label: 'None', values: [0] }, { key: 'other', label: 'Other', values: [3] },
    ] };
    for (const key of ['other', 'none', 'missing']) expect(pointOf(channels, data, key, 'New')).toBeNull();
    expect(pointOf({ ...channels, measures: ['chats.firstReply'] }, data, 'x', 'Reply')).toMatchObject({ metric: 'firstReply', expected: undefined });
    expect(pointOf({ ...channels, split: 'channel' }, data, 'x', 'New')?.expected).toBe(95);
    expect(pointOf(channels, data, 'x', 'New')?.expected).toBe(90);
  });

  it('treats zeros as an answer for a number but not for a chart', () => {
    const zeros: VizData = { columns: [], time: true, totals: [0], rows: [{ key: 'a', label: 'a', values: [0] }] };
    expect(isQuiet('number', zeros)).toBe(false);
    expect(isQuiet('line', zeros)).toBe(true);
    expect(isQuiet('number', { ...zeros, rows: [] })).toBe(false);
    expect(isQuiet('number', { ...zeros, totals: [null], rows: [] })).toBe(true);
    expect(drawnKind(days, { time: true, daily: true, rows: 1, columns: [{ unit: 'count', additive: true }], split: false })).toEqual({ kind: 'line', why: null });
  });
});
