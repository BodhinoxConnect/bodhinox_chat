// Analytics > Conversations, the inbox reports (backlog 318): the figures and their names, what each member gets of the list, the
// two downloads without phone numbers, and what the page says when something is missing.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ report: {} as Record<string, unknown>, list: {} as Record<string, unknown>, asked: [] as string[], role: 'agent' as string | null, csv: [] as unknown[][], clicks: [] as (() => void)[] }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ roleFor: () => h.role }) }));
vi.mock('@/components/inbox/use-agent-filter', () => ({ useAgentFilter: () => ({ members: [] }) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string, query: string, enabled = true) => {
    const base = { data: null, error: false, status: null, refusal: null, loading: false, refreshing: false, retry: () => {} };
    if (!path.startsWith('inbox-reports')) return base;
    if (enabled) h.asked.push(path);
    return { ...base, ...(path === 'inbox-reports' ? h.report : enabled ? h.list : {}) };
  },
}));
vi.mock('./csv', async (original) => ({ ...(await original<typeof import('./csv')>()), downloadCsv: (...args: unknown[]) => { h.csv.push(args); return ''; } }));
// There is no browser here: the two downloads are kept, to be pressed after the render.
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: ({ children, onClick, disabled }: { children?: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    if (onClick && !disabled) h.clicks.push(onClick);
    return <button type="button" disabled={disabled}>{children}</button>;
  },
}));

import type { InboxReport, UnansweredChat } from '@/lib/analytics/inbox-reports';
import en from '../../../../messages/en.json';
import { AnalyticsFiltersProvider } from './context';
import { InboxReports } from './inbox-reports';

const t = en.Analytics.inboxReports;
const figures = { received: 0, closed: 0, sent: 0, resolved: 0, unanswered: 0 };
const inbox: InboxReport = {
  received: { total: 10, open: 6, closed: 3, noHours: 1 },
  sent: { total: 12, kinds: { campaign: 4, ai: 1, automation: 1, api: 1, team: 2, phone_app: 1, system: 1, sequence: 1 } },
  whatsapp: { total: 11, inWindow: 7, outside: 4, charged: 5, free: 5, notReported: 1, reasons: { freeTier: 1, exempt: 1, entryPoint: 1, service: 1, other: 1 } },
  resolved: 5, unanswered: 3,
  numbers: [{ ...figures, key: 'n1', label: '+91 98765 43210', received: 8 }, { ...figures, key: 'hidden', label: null }, { ...figures, key: 'none', label: null }, { ...figures, key: 'other', label: null }, { ...figures, key: 'n2', label: null }],
};
const chat = (id: string, over: Partial<UnansweredChat> = {}): UnansweredChat =>
  ({ id, channel: 'whatsapp', name: 'Asha', phone: '919876543210', person: 'Ravi', number: 'Shop', at: '2026-12-20T10:00:00.000Z', ...over });
const rows = [chat('c1'), chat('c2', { name: '+91 98765 43211', person: null, number: null })];
const range = { startDay: '2026-12-01', endDay: '2026-12-26', timezone: 'UTC' };
const render = () => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><AnalyticsFiltersProvider><InboxReports /></AnalyticsFiltersProvider></NextIntlClientProvider>);
const boxes = (html: string) => html.match(/role="checkbox"/g)?.length ?? 0;

beforeEach(() => Object.assign(h, { report: { data: { range, inbox } }, list: { data: { visible: 3, rows } }, asked: [], role: 'agent', csv: [], clicks: [] }));

describe('inbox reports', () => {
  it('names every part and says what the figures cannot tell apart', () => {
    const html = render();
    for (const text of ['10 messages received', t.closed, t.noHours, '12 messages sent', 'Sequence', t.notices, 'Phone app', '11 WhatsApp messages sent', t.inWindow, t.notReported,
      ...Object.values(t.reasons), t.otherNumbers, t.otherChannels, t.unnamedNumber, en.Analytics.spend.noNumber, '3 of 5 resolved chats', t.hoursNote, t.awayNote])
      expect(html).toContain(text.replaceAll("'", '&#x27;'));
    expect(html).toContain('href="/inbox?c=c1"');
  });

  it('gives tick boxes only to someone who may change chats, and the list only to someone who may open them', () => {
    expect(boxes(render())).toBe(3); // two rows and "Select all"
    h.role = 'viewer';
    const viewer = render();
    expect(boxes(viewer)).toBe(0);
    expect(viewer).toContain('/inbox?c=c1');
    Object.assign(h, { role: null, asked: [] });
    const none = render();
    expect(h.asked).toEqual(['inbox-reports']);
    expect(none).toContain(t.needsChats);
    expect(none).not.toContain('/inbox?c=');
  });

  it('says when some chats are not visible, and when only the newest are listed', () => {
    expect(render()).not.toContain(t.hidden);
    h.list = { data: { visible: 2, rows } };
    expect(render()).toContain(t.hidden);
    h.list = { data: { visible: 700, rows } };
    expect(render()).toContain('Showing the newest 500.');
    h.list = { data: { visible: 0, rows: [] } };
    expect(render()).toContain(t.noneVisible);
    h.report = { data: { range, inbox: { ...inbox, unanswered: 0 } } };
    expect(render()).toContain(t.unansweredEmpty);
  });

  it('downloads both tables as shown, without phone numbers', () => {
    render();
    h.clicks.forEach((click) => click());
    expect(h.csv).toHaveLength(2);
    expect(h.csv[0][1]).toEqual(['Number', 'Messages received', t.cols.closed, 'Messages sent', 'Resolved', t.cols.unanswered]);
    expect((h.csv[0][2] as unknown[][]).slice(1)[0]).toEqual([t.otherNumbers, 0, 0, 0, 0, 0]);
    expect((h.csv[1][2] as unknown[][])[0].slice(0, 3)).toEqual(['Asha', 'Ravi', 'Shop']);
    expect((h.csv[1][2] as unknown[][])[1][1]).toBe('Unassigned');
    expect(JSON.stringify(h.csv)).not.toMatch(/98765/);
  });

  it('answers a period over 90 days in words, and an empty one without tables', () => {
    h.report = { error: true, status: 400, refusal: { code: 'range_too_long' } };
    const long = render();
    expect(long).toContain('These reports cover up to 90 days.');
    expect(long).not.toContain('<table');
    const zero = (o: object): never => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? 0 : k === 'numbers' ? [] : v))) as never;
    Object.assign(h, { report: { data: { range, inbox: zero(inbox) } }, list: { data: { visible: 0, rows: [] } }, clicks: [] });
    const empty = render();
    for (const text of [t.noneReceived, t.noneSent, t.numbersEmpty, t.unansweredEmpty]) expect(empty).toContain(text);
    expect(empty).not.toContain('<table');
    expect(h.clicks).toEqual([]);
  });
});
