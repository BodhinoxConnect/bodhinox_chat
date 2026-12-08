// The /support page's details panel, rendered with the English messages.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '@app-messages';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { TicketDetails } from './ticket-details';
import type { SupportConversationView, SupportMessageView, SupportThread } from '@/components/support/support-api';

const messages = { KhagaSupport: (en as Record<string, unknown>).KhagaSupport } as Record<string, unknown>;
const render = (thread: SupportThread) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC" now={new Date('2026-12-08T10:00:00Z')}>
    <TicketDetails thread={thread} onReply={() => undefined} />
  </NextIntlClientProvider>,
);
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x27;/g, "'")
  .replace(/\s+/g, ' ').trim();

const conv = (over: Partial<SupportConversationView> = {}): SupportConversationView => ({
  id: 'c1', subject: 'Contacts table is empty', status: 'open', topic: 'broken', lastAuthor: 'staff', lastMessageAt: '2026-12-08T09:00:00.000Z',
  handedOff: true, ticketKey: 'CS-0004', ticketStatus: 'open', assigneeName: 'Asha', closedAt: null, csat: null, unread: false, own: true,
  authorName: null, preview: null, previewNotice: null, ...over,
});
const msg = (over: Partial<SupportMessageView> = {}): SupportMessageView => ({
  id: over.id ?? 'm', author: 'member', body: 'hi', notice: null, staffName: null, systemEvent: null, annotations: null,
  attachments: [], articles: [], createdAt: '2026-12-08T08:00:00.000Z', ...over,
});
const shot = '3f1c2a8e-1111-4a2b-8c3d-000000000002';
const note = {
  id: '3f1c2a8e-1111-4a2b-8c3d-000000000001', path: '/contacts', element: { tag: 'table', role: null, label: 'Contacts' }, note: 'Empty',
  selector: 'main table', rect: null, viewport: null, screenshot_id: shot, captured_at: '2026-12-08T08:00:00.000Z',
  location: { area: 'contacts.table', crumbs: ['Contacts', 'People', 'Contacts table'], files: [], route: '/contacts', query: {}, tab: null, dialog: null },
};
const file = (id: string, kind: 'file' | 'screenshot', name: string) => ({
  id, kind, name, mime: kind === 'file' ? 'application/pdf' : 'image/webp', size: 2048, width: null, height: null, scanState: 'not_scanned' as const,
});

describe('ticket details', () => {
  it('shows a ticket with its key, chip, topic, handler, where it was raised and its note and file', () => {
    const html = render({
      conversation: conv(),
      messages: [msg({ annotations: [note], attachments: [file(shot, 'screenshot', 'screenshot.webp'), file('f1', 'file', 'invoice.pdf')] })],
    });
    const t = text(html);
    expect(html).toContain('data-support-area="support.details"');
    expect(html).toContain('data-support-redact=""');
    expect(t).toContain('Ticket CS-0004');
    expect(html).toContain('data-testid="khaga-ticket-chip"');
    expect(t).toContain('Topic Something');
    expect(t).toContain('Handled by Asha');
    expect(t).toContain('Started by You');
    expect(t).toContain('Raised from Contacts › People › Contacts table /contacts');
    expect(t).toContain('Page notes (1)');
    expect(html.match(/data-testid="support-file-card"/g)).toHaveLength(1);
    // The note's own screenshot is on its card, not listed again.
    expect(t).toContain('Screenshots and files (1)');
    expect(t).toContain('invoice.pdf');
    expect(t).toContain('Started');
    expect(t).not.toContain('Write a reply');
  });

  it('says a Khaga-only chat was not sent to the team, with no handler', () => {
    const t = text(render({ conversation: conv({ status: 'bot', handedOff: false, ticketKey: null, ticketStatus: null, assigneeName: null, lastAuthor: 'khaga', topic: null }), messages: [msg()] }));
    expect(t).toContain('Not sent to the team');
    expect(t).not.toContain('Handled by');
    expect(t).toContain('Answered by Khaga');
    expect(t).not.toContain('Raised from');
  });

  it("names the teammate on a teammate's thread, without Write a reply", () => {
    const t = text(render({ conversation: conv({ own: false, authorName: 'Ravi', status: 'resolved', ticketStatus: 'solved' }), messages: [msg()] }));
    expect(t).toContain('Started by Ravi');
    expect(t).not.toContain('Write a reply');
  });

  it('offers Write a reply on the own resolved thread, with the rating', () => {
    const t = text(render({ conversation: conv({ status: 'resolved', ticketStatus: 'solved', csat: 'good' }), messages: [msg()] }));
    expect(t).toContain('Resolved. Write again to reopen it.');
    expect(t).toContain('Write a reply');
    expect(t).toContain('Your rating Good');
  });

  it('leaves Started out when 200 messages came back (the first is not the start)', () => {
    const many = Array.from({ length: 200 }, (_, i) => msg({ id: `m${i}` }));
    const t = text(render({ conversation: conv(), messages: many }));
    expect(t).not.toMatch(/Started (?!by)/);
    expect(t).toContain('Updated');
    expect(text(render({ conversation: conv(), messages: [msg()] }))).toMatch(/Started (?!by)/);
  });
});

describe('test case', () => {
  const tc = { id: 'CON-PPL-01', title: 'Table loads with columns, count and pager', module: { id: 'contacts', title: 'Contacts' } };
  it('shows a Test case row and the chip on the note card when a note carries one', () => {
    const html = render({ conversation: conv(), messages: [msg({ annotations: [{ ...note, test_case: tc }] })] });
    expect(text(html)).toContain('Test case CON-PPL-01 · Table loads with columns, count and pager');
    expect(html).toContain('data-testid="support-details-test-case"');
    expect(html).toContain('data-testid="support-annotation-test-case"');
  });
  it('has no row without one', () => {
    const html = render({ conversation: conv(), messages: [msg({ annotations: [note] })] });
    expect(html).not.toContain('support-details-test-case');
    expect(html).not.toContain('support-annotation-test-case');
  });
});
