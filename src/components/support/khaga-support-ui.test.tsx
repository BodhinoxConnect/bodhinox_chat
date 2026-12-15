// Khaga Support panel pieces, rendered with the English messages: the Support row, the Messages tab's
// sections (Waiting on you, Open, Resolved closed up) and state chips, the ticket chip,
// status lines, the rating card, the annotation preview card, file cards, the composer's limits, the note
// card's kinds and fields (Bug | Feature | Question), and the inline "Talk to a person about" topics.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '@app-messages';

const h = vi.hoisted(() => ({ state: { enabled: true as boolean | null, open: false, unread: 0, drafts: 0, annotating: false } }));
vi.mock('./support-store', () => ({ useSupport: () => h.state, setSupport: vi.fn(), toggleSupport: vi.fn() }));
vi.mock('next/navigation', () => ({ usePathname: () => '/inbox' }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { SupportLauncher } from './support-button';
import { CsatCard, MessagesView, SystemLine, TicketChip, TopicPicker } from './khaga-support';
import { NoteKindPicker, NoteReportFields, emptyReport, reportBlocked, reportOf } from './note-report';
import { AnnotationCard, FileCard } from './support-cards';
import { SupportComposer } from './support-composer';
import type { SupportConversationView, SupportMessageView } from './support-api';

const messages = { KhagaSupport: (en as Record<string, unknown>).KhagaSupport } as Record<string, unknown>;
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC" now={new Date('2026-12-07T10:00:00Z')}>{node}</NextIntlClientProvider>,
);
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x27;/g, "'")
  .replace(/\s+/g, ' ').trim();

describe('Support row', () => {
  it('is hidden until the server says Khaga Support is on', () => {
    h.state = { ...h.state, enabled: null };
    expect(render(<SupportLauncher />)).toBe('');
    h.state = { ...h.state, enabled: false };
    expect(render(<SupportLauncher />)).toBe('');
  });

  it('shows "Support" with unseen replies in red, else saved notes in blue', () => {
    h.state = { enabled: true, open: false, unread: 2, drafts: 3, annotating: false };
    let html = render(<SupportLauncher />);
    expect(html).toContain('data-testid="khaga-launcher"');
    expect(text(html)).toContain('Support');
    expect(html).toContain('aria-label="Khaga Support, 2 new replies"');
    expect(html).toMatch(/bg-red-500[^"]*"[^>]*>2</);
    h.state = { ...h.state, unread: 0 };
    html = render(<SupportLauncher />);
    expect(html).toMatch(/bg-primary text-primary-foreground[^"]*"[^>]*>3</);
    h.state = { ...h.state, open: true };
    expect(render(<SupportLauncher />)).not.toContain('khaga-unread');
  });
});

describe('ticket chip', () => {
  const chip = (ticketStatus: 'new' | 'open' | 'pending' | 'solved', assigneeName: string | null = null) =>
    text(render(<TicketChip c={{ ticketKey: 'CS-0042', ticketStatus, assigneeName }} />));
  it('reads CS-0042 · In queue / Assigned / Waiting on you / Resolved', () => {
    expect(chip('new')).toBe('CS-0042 · In queue');
    expect(chip('open', 'Asha')).toBe('CS-0042 · Assigned');
    expect(chip('pending', 'Asha')).toBe('CS-0042 · Waiting on you');
    expect(chip('solved', 'Asha')).toBe('CS-0042 · Resolved');
    expect(render(<TicketChip c={{ ticketKey: null, ticketStatus: null, assigneeName: null }} />)).toBe('');
  });
});

describe('status lines', () => {
  const m = (systemEvent: string | null, body: string, staffName: string | null = null): SupportMessageView => ({
    id: '1', author: 'system', body, notice: null, staffName, systemEvent, annotations: null, attachments: [], articles: [],
    createdAt: '2026-12-07T09:00:00.000Z',
  });
  it('translates known events with the ticket key and first name', () => {
    expect(text(render(<SystemLine m={m('ticket_queued', 'x')} ticketKey="CS-0042" />)))
      .toBe("We've received your request. Ticket CS-0042 is in the queue.");
    expect(text(render(<SystemLine m={m('ticket_assigned', 'x', 'Asha')} ticketKey="CS-0042" />)))
      .toBe('Asha from Bodhinox Support is handling your ticket.');
    expect(text(render(<SystemLine m={m('ticket_solved', 'x')} ticketKey="CS-0042" />))).toBe('Your ticket was resolved.');
  });
  it('falls back to the line the server wrote', () => {
    expect(text(render(<SystemLine m={m('ticket_assigned', 'Ravi from Bodhinox Support is handling your ticket.')} ticketKey={null} />)))
      .toBe('Ravi from Bodhinox Support is handling your ticket.');
    expect(text(render(<SystemLine m={m('something_new', 'A new kind of update.')} ticketKey={null} />))).toBe('A new kind of update.');
  });
});

describe('rating card', () => {
  const onRate = vi.fn(async () => true);
  it('asks Good or Bad on the author’s solved ticket only', () => {
    expect(render(<CsatCard conversation={{ csat: null, ticketStatus: 'solved', own: true }} onRate={onRate} />)).toContain('data-testid="khaga-csat"');
    expect(text(render(<CsatCard conversation={{ csat: null, ticketStatus: 'solved', own: true }} onRate={onRate} />)))
      .toContain('How was the help you got? Good Bad');
    expect(render(<CsatCard conversation={{ csat: null, ticketStatus: 'pending', own: true }} onRate={onRate} />)).toBe('');
    expect(render(<CsatCard conversation={{ csat: null, ticketStatus: 'solved', own: false }} onRate={onRate} />)).toBe('');
  });
  it('thanks once rated', () => {
    expect(text(render(<CsatCard conversation={{ csat: 'good', ticketStatus: 'closed', own: true }} onRate={onRate} />)))
      .toBe('Thanks! You rated this Good.');
  });
});

describe('annotation preview card', () => {
  const a = {
    id: '3f1c2a8e-1111-4a2b-8c3d-000000000001', path: '/inbox', element: { tag: 'button', role: null, label: 'Send' },
    note: 'Nothing happens when I click', selector: 'main > div > button', rect: { x: 1, y: 2, width: 30, height: 20 },
    viewport: { width: 1280, height: 800 }, screenshot_id: '3f1c2a8e-1111-4a2b-8c3d-000000000002', captured_at: '2026-12-07T09:30:00.000Z',
  };
  it('shows the thumbnail button, the <button/> chip with its label, the page and More details', () => {
    const html = render(<AnnotationCard a={a} index={1} />);
    expect(html).toContain('data-testid="support-thumbnail"');
    expect(html).toContain('aria-label="Screenshot of note 1"');
    expect(html).toContain('&lt;button/&gt;');
    const t = text(html);
    expect(t).toContain('<button/> Send');
    expect(t).toContain('/inbox');
    expect(t).toContain('More details');
    expect(t).toContain('main > div > button');
    expect(t).toContain('1280×800');
    expect(t).toContain('Dec 7, 2026');
  });
  it('says so when there is no screenshot', () => {
    expect(text(render(<AnnotationCard a={{ ...a, screenshot_id: null }} />))).toContain('No screenshot');
  });
  it('reads Feature for the idea kind, and an old note still shows what the member was doing', () => {
    expect(text(render(<AnnotationCard a={{ ...a, report: { kind: 'idea', did: null, expected: null, happened: null } }} />))).toContain('Feature');
    const old = text(render(<AnnotationCard a={{ ...a, report: { kind: 'bug', did: 'Opening the inbox', expected: null, happened: null } }} />));
    expect(old).toContain('What were you doing? Opening the inbox');
  });
});

describe('file card', () => {
  it('shows name, size and Download; images get a thumbnail', () => {
    const file = { id: 'f1', kind: 'file' as const, name: 'invoice.pdf', mime: 'application/pdf', size: 340 * 1024, width: null, height: null, scanState: 'not_scanned' as const };
    const html = render(<FileCard file={file} />);
    expect(text(html)).toContain('invoice.pdf 340 KB');
    expect(html).toContain('aria-label="Download invoice.pdf"');
    expect(html).not.toContain('support-thumbnail');
    expect(render(<FileCard file={{ ...file, name: 'shot.webp', mime: 'image/webp' }} />)).toContain('support-thumbnail');
  });
});

describe('note card', () => {
  const inputs = (html: string) => [...html.matchAll(/<input[^>]*aria-label="([^"]+)"/g)].map((m) => m[1].replace(/&#x27;/g, "'"));
  it('offers Bug, Feature and Question', () => {
    expect(text(render(<NoteKindPicker value="bug" onChange={() => undefined} />))).toBe('Bug Feature Question');
  });
  it('asks a bug what was expected and what happened instead, and a feature or question nothing more', () => {
    const bug = render(<NoteReportFields value={emptyReport()} onChange={() => undefined} />);
    expect(bug).toContain('data-testid="khaga-note-report"');
    expect(inputs(bug)).toEqual(['What did you expect?', 'What happened instead?']);
    for (const kind of ['idea', 'question'] as const) {
      expect(render(<NoteReportFields value={{ ...emptyReport(), kind }} onChange={() => undefined} />)).toBe('');
    }
  });
  it('saves did as null, and no answers for a feature or a question', () => {
    const typed = { kind: 'bug' as const, expected: ' My  contacts ', happened: 'Empty' };
    expect(reportOf(typed)).toEqual({ kind: 'bug', did: null, expected: 'My contacts', happened: 'Empty' });
    expect(reportOf({ ...typed, kind: 'idea' })).toEqual({ kind: 'idea', did: null, expected: null, happened: null });
    expect(reportOf({ ...typed, kind: 'question' })).toEqual({ kind: 'question', did: null, expected: null, happened: null });
  });
  it('blocks an email or phone number only in the fields it shows', () => {
    expect(reportBlocked({ kind: 'bug', expected: 'mail me at a@b.co', happened: '' })).toBe(true);
    expect(reportBlocked({ kind: 'idea', expected: 'mail me at a@b.co', happened: '' })).toBe(false);
  });
});

describe('topic picker', () => {
  it('shows "Talk to a person about" with four topics and no Cancel', () => {
    const html = render(<TopicPicker busy={false} onPick={() => undefined} />);
    expect(html).toContain('data-testid="khaga-topic"');
    expect(text(html)).toBe("Talk to a person about A question Something's broken Billing An idea");
    expect(html.match(/<button/g)).toHaveLength(4);
  });
});

describe('composer', () => {
  it('leaves the page notes unchecked unless asked', () => {
    const html = render(<SupportComposer placeholder="Ask" notes={3} defaultAttachNotes={false} sending={false} onSend={async () => true} />);
    expect(text(html)).toContain('Attach my 3 page notes');
    expect(html).toMatch(/<input type="checkbox"(?![^>]*checked)/);
  });

  it('shows the privacy hint and the file limits, and offers saved page notes', () => {
    const html = render(<SupportComposer placeholder="Write to the team…" notes={2} defaultAttachNotes sending={false} onSend={async () => true} />);
    const t = text(html);
    expect(t).toContain("Don't paste your customers' personal data.");
    expect(t).toContain('Up to 5 files, 10 MB each, 25 MB in total.');
    expect(t).toContain('Attach my 2 page notes');
    expect(html).toContain('accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.csv,.log,.json,.docx,.xlsx,.mp4,.webm"');
    expect(html).toContain('aria-label="Attach files"');
  });
});

describe('Messages tab', () => {
  const conv = (over: Partial<SupportConversationView>): SupportConversationView => ({
    id: 'c', subject: 'Subject', status: 'bot', topic: null, lastAuthor: 'member', lastMessageAt: '2026-12-07T09:00:00.000Z',
    handedOff: false, ticketKey: null, ticketStatus: null, assigneeName: null, closedAt: null, csat: null, unread: false, own: true,
    authorName: null, preview: null, previewNotice: null, ...over,
  });
  const ticket = (id: string, subject: string, ticketStatus: SupportConversationView['ticketStatus'], over: Partial<SupportConversationView> = {}) =>
    conv({ id, subject, status: ticketStatus === 'solved' ? 'resolved' : 'open', handedOff: true, ticketKey: `CS-${id}`, ticketStatus, ...over });
  const view = (list: SupportConversationView[] | null) => render(
    <MessagesView list={list} listError={false} onClose={() => undefined} onRetry={() => undefined} onOpenThread={() => undefined} onAsk={() => undefined} />,
  );
  const mixed = [
    ticket('0101', 'Invoice total is wrong', 'pending', { topic: 'billing' }),
    ticket('0102', 'Send button spins', 'new'),
    conv({ id: 'k1', subject: 'Why no answer', previewNotice: 'no_answer', lastAuthor: 'khaga' }),
    ticket('0103', 'Old resolved ticket', 'solved'),
    conv({ id: 'k2', subject: 'Answered by the bot', lastAuthor: 'khaga' }),
  ];

  it('shows Waiting on you, then Open, then a closed Resolved row', () => {
    const html = view(mixed);
    const t = text(html);
    expect(t.indexOf('Waiting on you')).toBeLessThan(t.indexOf('Open'));
    expect(t.indexOf('Open')).toBeLessThan(t.indexOf('Resolved'));
    expect(t).toContain('Resolved 2');
    expect(html).toMatch(/data-testid="khaga-group-resolved"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-testid="khaga-group-resolved"/);
    expect(t).not.toContain('Old resolved ticket');
    expect(t).not.toContain('Answered by the bot');
  });

  it('puts a chat Khaga could not answer under Waiting on you with "Needs a person"', () => {
    const waiting = view(mixed).split('data-testid="khaga-group-open"')[0];
    expect(text(waiting)).toContain('Why no answer');
    expect(waiting).toMatch(/data-testid="khaga-state-chip" data-state="needsPerson"/);
    expect(text(waiting)).toContain('Needs a person');
  });

  it('opens Resolved with "1 new" when one has something unseen', () => {
    const html = view([ticket('0103', 'Old resolved ticket', 'solved', { unread: true }), conv({ id: 'k2', subject: 'Answered by the bot', lastAuthor: 'khaga' })]);
    expect(html).toContain('aria-expanded="true"');
    const t = text(html);
    expect(t).toContain('1 new');
    expect(t).toContain('Old resolved ticket');
    expect(t).toContain('Answered by Khaga');
  });

  it('says all caught up when only resolved threads remain', () => {
    expect(text(view([ticket('0103', 'Old resolved ticket', 'solved')]))).toContain("You're all caught up.");
    expect(text(view(mixed))).not.toContain("You're all caught up.");
  });

  it('shows the whole subject on up to two lines', () => {
    const long = 'A very long subject that goes on and on about the billing page and what happened there';
    const html = view([ticket('0101', long, 'pending')]);
    expect(html).toContain('line-clamp-2');
    expect(html).toContain(`title="${long}"`);
  });

  it('has the expand link and a header Ask button, and no big Ask button under the list', () => {
    const html = view(mixed);
    expect(html).toMatch(/<a[^>]*href="\/support"[^>]*data-testid="khaga-expand"|<a[^>]*data-testid="khaga-expand"[^>]*href="\/support"/);
    expect(html).toMatch(/aria-label="Ask a question"[^>]*data-testid="khaga-messages-ask"/);
    expect(text(html)).not.toContain('Ask a question');
  });

  it('keeps the empty state', () => {
    const t = text(view([]));
    expect(t).toContain('No messages yet');
    expect(t).toContain('Ask a question');
  });
});
