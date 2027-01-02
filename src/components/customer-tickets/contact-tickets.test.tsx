// The Tickets section and the ticket dialog (v2.2-d). Rendered statically with the dialog replaced by a
// recorder, so its submit handler can be called.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import type { TicketDto, TicketEventDto } from '@/lib/customer-tickets/types';

const h = vi.hoisted(() => ({
  forms: [] as { onSubmit?: (event: unknown) => void }[], send: vi.fn(), changed: vi.fn(),
  tickets: [] as unknown[] | null, failed: false,
}));
vi.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => {
    const child = React.Children.toArray(children)[0] as React.ReactElement<{ onSubmit?: () => void }> | undefined;
    if (React.isValidElement(child) && child.type === 'form') h.forms.push(child.props);
    return <>{children}</>;
  };
  return { Dialog: Pass, DialogContent: Pass, DialogFooter: Pass, DialogHeader: Pass, DialogTitle: Pass };
});
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata', formatDate: String }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.send }));
vi.mock('./use-tickets', async (original) => ({
  ...(await original<typeof import('./use-tickets')>()), announceTicketsChanged: h.changed,
  useTickets: () => ({ tickets: h.tickets, failed: h.failed, reload: vi.fn() }),
}));

import { ContactTickets } from './contact-tickets';
import { changedFieldValues, offersSolvedMessage, TicketDialog, ticketDueAt, TicketFormAnswersBox, TicketHistoryLine, TicketNoticeLine } from './ticket-dialog';
import { ticketCount, ticketFailureKey, ticketsUrl } from './use-tickets';

const ticket = (over: Partial<TicketDto> = {}): TicketDto => ({
  id: 't1', number: 12, subject: 'Lamp <b>broken</b>', description: null, status: 'open', priority: 'normal', due_at: null, assigned_to: null, team_id: null,
  contact_id: 'p1', conversation_id: 'c1', message_id: null, created_by: null, solved_at: null, closed_at: null, overdue_at: null, created_at: '', updated_at: '', ...over,
});
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const list = (over: Partial<React.ComponentProps<typeof ContactTickets>> = {}) =>
  render(<ContactTickets contactId="p1" conversationId="c1" canWrite {...over} />);
const dialog = (over: Partial<React.ComponentProps<typeof TicketDialog>> = {}) => render(<TicketDialog ticket={null} onClose={() => {}} {...over} />);
const submit = () => h.forms.at(-1)!.onSubmit!({ preventDefault: () => {} });
const sent = () => h.send.mock.calls.map(([url, init]) => [url, init?.method, init?.body ? JSON.parse(init.body) : undefined]);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { tickets: [], failed: false });
  h.forms.length = 0;
  h.send.mockImplementation(async () => new Response('{}', { status: 200 }));
});

describe('ContactTickets', () => {
  it('lists number, subject (escaped), status, priority when not normal, and due day', () => {
    h.tickets = [ticket({ priority: 'urgent', due_at: '2027-03-05T00:00:00.000Z' }), ticket({ id: 't2', number: 11, status: 'closed' })];
    const html = list();
    expect(html).toContain('#12');
    expect(html).toContain('Lamp &lt;b&gt;broken');
    expect(html.match(/data-testid="contact-ticket"/g)).toHaveLength(2);
    expect(html).toContain('Urgent');
    expect(html).not.toContain('Normal');
    expect(html).toMatch(/Mar 5|5 Mar/);
    expect(html).toContain('Closed');
  });
  it('offers a new ticket only to a member who can write, with a chat open', () => {
    expect(list()).toContain('New ticket');
    expect(list()).toContain('No tickets.');
    expect(list({ canWrite: false })).not.toContain('New ticket');
    expect(list({ conversationId: null })).not.toContain('New ticket');
  });
  it('a failed load shows the error, never an empty list', () => {
    Object.assign(h, { tickets: null, failed: true });
    expect(list()).toContain('role="alert"');
    expect(list()).not.toContain('No tickets.');
  });
  it('asks for one contact and shows a full list as 50+', () => {
    expect(ticketsUrl('p1')).toBe('/api/tickets?contact_id=p1&limit=50');
    expect([ticketCount(3), ticketCount(50)]).toEqual(['3', '50+']);
  });
});

describe('TicketDialog', () => {
  it('shows the answers of the form a flow opened the ticket for (escaped), or that they are gone', () => {
    const html = render(<TicketFormAnswersBox answers={{ text: 'Form submitted: Repair\nWhat broke: <b>lamp</b>' }} />);
    expect(html).toContain('Form answers');
    expect(html).toContain('What broke: &lt;b&gt;lamp&lt;/b&gt;');
    expect(render(<TicketFormAnswersBox answers={{ text: null }} />)).toContain('deleted or hidden');
    expect(dialog({ ticket: ticket() })).not.toContain('Form answers');
  });
  it('a closed ticket, or any ticket for a viewer, opens read only', () => {
    for (const html of [dialog({ ticket: ticket({ status: 'closed' }) }), dialog({ ticket: ticket(), canWrite: false })]) {
      expect(html).toContain('Ticket #12');
      expect(html).toMatch(/id="ticket-subject"[^>]*readOnly|readOnly=""[^>]*id="ticket-subject"/i);
      expect(html).not.toContain('>Save<');
    }
    expect(dialog({ ticket: ticket({ status: 'closed' }) })).toContain('cannot be changed or reopened');
    submit();
    expect(h.send).not.toHaveBeenCalled();
    expect(dialog({ ticket: ticket() })).toContain('>Save<');
  });
  it('a new ticket sends what it is about; an untouched edit sends nothing', async () => {
    dialog({ link: { message_id: 'm1' } });
    submit();
    await vi.waitFor(() => expect(h.changed).toHaveBeenCalledTimes(1));
    const onClose = vi.fn();
    dialog({ ticket: ticket(), link: { message_id: 'm1' }, onClose });
    submit();
    expect(onClose).toHaveBeenCalled();
    expect(sent()).toEqual([['/api/tickets', 'POST',
      { message_id: 'm1', subject: '', description: null, priority: 'normal', due_at: null, assigned_to: null, team_id: null }]]);
  });
  it('names a refusal', () => {
    expect([404, 403, 409, 429, 500].map((status) => ticketFailureKey({ ok: false, status }))).toEqual(['gone', 'readOnly', 'closed', 'tooMany', 'failed']);
  });
  it('writes the history in words, with today\'s names', () => {
    const line = (over: Partial<TicketEventDto>) => render(<TicketHistoryLine name={(kind, id) => (id === 'u1' ? `${kind} Asha` : null)}
      event={{ id: 'e', actor_id: 'u1', kind: 'created', from_value: null, to_value: null, created_at: 'then', ...over }} />);
    expect(line({})).toContain('Ticket created');
    expect(line({ kind: 'status', from_value: 'open', to_value: 'solved' })).toContain('from Open to Solved');
    expect(line({ kind: 'assignee', to_value: 'u1' })).toContain('from none to assignee Asha');
    expect(line({ kind: 'team', from_value: 'gone' })).toContain('from ? to none');
    expect(line({ kind: 'subject' })).toContain('Subject edited');
  });
});

describe('ticket dialog, part 2 (v2.2-e)', () => {
  it('a picked day is due at its end in the workspace zone, and still reads as that day', () => {
    expect(ticketDueAt('2027-03-05', 'Asia/Kolkata')).toBe('2027-03-05T18:29:00.000Z');
    expect(ticketDueAt('2027-03-05', 'America/Los_Angeles')).toBe('2027-03-06T07:59:00.000Z');
    expect(ticketDueAt('', 'UTC')).toBeNull();
    h.tickets = [ticket({ due_at: '2027-03-05T18:29:00.000Z' })];
    expect(list()).toMatch(/Mar 5|5 Mar/);
  });
  it('sends only the field values that changed; an emptied one is cleared', () => {
    const field = (id: string, value: string | null) => ({ id, name: id, type: 'text' as const, choices: [], value });
    expect(changedFieldValues([field('a', 'x'), field('b', 'y'), field('c', null), field('d', 'z')], { a: 'x ', b: ' ', c: 'new' })).toEqual({ b: null, c: 'new' });
  });
  it('offers to tell the customer only while solving a ticket with a chat, and only when it is turned on', () => {
    expect(offersSolvedMessage(ticket(), 'solved', true)).toBe(true);
    for (const [before, status, enabled] of [[ticket(), 'solved', false], [ticket(), 'closed', true], [ticket({ status: 'solved' }), 'solved', true], [ticket({ conversation_id: null }), 'solved', true], [null, 'solved', true]] as const)
      expect(offersSolvedMessage(before, status, enabled)).toBe(false);
  });
  it('says what became of the message', () => {
    const line = (status: 'sent' | 'skipped' | 'unknown' | 'pending', reason: 'window_closed' | null = null) => render(<TicketNoticeLine notice={{ status, reason, created_at: 'then' }} />);
    expect(line('sent')).toContain('The customer was told on then.');
    expect(line('skipped', 'window_closed')).toContain('not told: the customer has not written in the last 24 hours');
    expect(line('unknown')).toContain('Check the chat before sending again');
    expect(line('pending')).toContain('on its way');
  });
});
