// The Tickets page (v2.2-e), rendered statically: effects do not run, so the list comes from a replaced hook.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import type { TicketDto } from '@/lib/customer-tickets/types';

const h = vi.hoisted(() => ({ role: 'agent', list: {} as Record<string, unknown> }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push: vi.fn() }), usePathname: () => '/tickets' }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'me' }, accountRole: h.role }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata', formatDate: String }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('./use-ticket-list', async (original) => ({ ...(await original<typeof import('./use-ticket-list')>()), useTicketList: () => h.list }));

import { droppedChoices, fieldFailureKey } from './ticket-settings-dialog';
import { TicketsPage } from './tickets-page';
import { appendPage, ticketListUrl } from './use-ticket-list';

const ticket = (over: Partial<TicketDto> = {}): TicketDto => ({
  id: 't1', number: 12, subject: 'Lamp <b>broken</b>', description: null, status: 'open', priority: 'normal', due_at: null, assigned_to: null, team_id: null,
  contact_id: 'p1', conversation_id: 'c1', message_id: null, created_by: null, solved_at: null, closed_at: null, overdue_at: null, created_at: '', updated_at: '', ...over,
});
const render = () => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TicketsPage /></NextIntlClientProvider>);
const show = (over: Record<string, unknown> = {}) => { h.list = { tickets: [], failed: false, reload: vi.fn(), hasMore: false, loadMore: vi.fn(), loadingMore: false, moreFailed: false, ...over }; return render(); };

beforeEach(() => { h.role = 'agent'; });

describe('TicketsPage', () => {
  it('lists number, subject (escaped), status, due day, who has it and the chat', () => {
    const html = show({ tickets: [ticket({ priority: 'urgent', due_at: '2020-03-05T18:29:00.000Z' }), ticket({ id: 't2', number: 11, status: 'solved', due_at: '2020-03-05T18:29:00.000Z', conversation_id: null })] });
    const [first, second] = [...html.matchAll(/<li[^>]*data-testid="ticket-row"[\s\S]*?<\/li>/g)].map((m) => m[0]);
    expect(first).toContain('#12');
    expect(first).toContain('Lamp &lt;b&gt;broken');
    for (const text of ['Open', 'Urgent', 'Overdue', 'Unassigned', 'href="/inbox?c=c1"']) expect(first).toContain(text);
    expect(first).toMatch(/Mar 5|5 Mar/);
    // Solved: late no more, and its chat is gone.
    expect(second).not.toContain('Overdue');
    expect(second).not.toContain('href=');
  });

  it('only admins get the ticket settings', () => {
    for (const role of ['viewer', 'agent']) { h.role = role; expect(show()).not.toContain('Ticket settings'); }
    h.role = 'admin';
    expect(show()).toContain('Ticket settings');
  });

  it('an empty list, a failed load and more to load each say so', () => {
    expect(show()).toContain('No tickets.');
    const failed = show({ tickets: null, failed: true });
    expect(failed).toContain('role="alert"');
    expect(failed).not.toContain('No tickets.');
    expect(show({ tickets: [ticket()], hasMore: true })).toContain('Load more');
    expect(show({ tickets: [ticket()] })).not.toContain('Load more');
  });

  it('asks for a page with its filters and lists a ticket that moved between pages once', () => {
    expect(ticketListUrl({ statuses: ['open', 'pending'], overdue: true }, 'cur')).toBe('/api/tickets?statuses=open%2Cpending&overdue=1&limit=50&cursor=cur');
    const page = appendPage([ticket(), ticket({ id: 't2' })], [ticket({ id: 't2', status: 'solved' }), ticket({ id: 't3' })]);
    expect(page.map((t) => [t.id, t.status])).toEqual([['t1', 'open'], ['t2', 'solved'], ['t3', 'open']]);
  });

  it('asks only before a choice really goes, not when its capitals change', () => {
    expect(droppedChoices(['Small', 'Large'], ['small', 'Large', 'Huge'])).toEqual([]);
    expect(droppedChoices(['Small', 'Large'], ['Smal', 'Large'])).toEqual(['Small']);
  });
  it('names a refused field change', () => {
    expect(['limit', 'name_taken', 'too_few', 'name_required'].map((code) => fieldFailureKey({ ok: false, status: 400, code }))).toEqual(['limit', 'nameTaken', 'choicesInvalid', 'failed']);
  });
});
