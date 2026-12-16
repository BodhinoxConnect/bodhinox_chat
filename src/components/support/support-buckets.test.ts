import { describe, expect, it } from 'vitest';
import {
  NO_FILTER, bucketOf, filterConversations, groupConversations, pickRecent, raisedFrom, resolvedNew, stateOf, threadFiles, threadNotes,
} from './support-buckets';
import type { SupportConversationView, SupportMessageView } from './support-api';

const conv = (over: Partial<SupportConversationView> = {}): SupportConversationView => ({
  id: over.id ?? 'c', subject: 'Subject', status: 'bot', topic: null, lastAuthor: 'member', lastMessageAt: '2026-12-08T09:00:00.000Z',
  handedOff: false, ticketKey: null, ticketStatus: null, assigneeName: null, closedAt: null, csat: null, unread: false, own: true,
  authorName: null, preview: null, previewNotice: null, ...over,
});
const ticket = (ticketStatus: SupportConversationView['ticketStatus'], over: Partial<SupportConversationView> = {}) =>
  conv({ status: 'open', handedOff: true, ticketKey: 'CS-0004', ticketStatus, ...over });

const msg = (over: Partial<SupportMessageView> = {}): SupportMessageView => ({
  id: over.id ?? 'm', author: 'member', body: 'hi', notice: null, staffName: null, systemEvent: null, annotations: null,
  attachments: [], articles: [], createdAt: '2026-12-08T09:00:00.000Z', ...over,
});
const note = (id: string, path: string, crumbs?: string[]) => ({
  id, path, element: { tag: 'button', role: null, label: null }, note: 'x', selector: 'b', rect: null, viewport: null,
  screenshot_id: null, captured_at: '2026-12-08T09:00:00.000Z',
  ...(crumbs ? { location: { area: null, crumbs, files: [], route: null, query: {}, tab: null, dialog: null } } : {}),
});
const file = (id: string) => ({
  id, kind: 'file' as const, name: `${id}.pdf`, mime: 'application/pdf', size: 1, width: null, height: null, scanState: 'not_scanned' as const,
});

describe('bucketOf', () => {
  it('puts each conversation in one section', () => {
    expect(bucketOf(conv({ status: 'resolved', handedOff: true }))).toBe('resolved');
    expect(bucketOf(ticket('pending'))).toBe('waiting');
    expect(bucketOf(ticket('pending', { own: false }))).toBe('open');
    expect(bucketOf(ticket('open', { lastAuthor: 'staff', assigneeName: 'Asha' }))).toBe('waiting');
    expect(bucketOf(ticket('open', { lastAuthor: 'staff', own: false }))).toBe('open');
    expect(bucketOf(ticket('new'))).toBe('open');
    expect(bucketOf(ticket('open', { assigneeName: 'Asha' }))).toBe('open');
    expect(bucketOf(ticket('on_hold', { lastAuthor: 'system' }))).toBe('open');
    for (const previewNotice of ['no_answer', 'unavailable'] as const) {
      expect(bucketOf(conv({ previewNotice, lastAuthor: 'khaga' }))).toBe('waiting');
      expect(bucketOf(conv({ previewNotice, lastAuthor: 'khaga', own: false }))).toBe('open');
    }
    expect(bucketOf(conv({ lastAuthor: 'khaga' }))).toBe('resolved');
    expect(bucketOf(conv({ lastAuthor: 'member' }))).toBe('open');
  });
});

describe('stateOf', () => {
  it('gives one chip per conversation', () => {
    expect(stateOf(ticket('new'))).toBe('ticket');
    expect(stateOf(conv({ status: 'resolved' }))).toBe('resolved');
    expect(stateOf(conv({ status: 'open', handedOff: true }))).toBe('sent');
    expect(stateOf(conv({ previewNotice: 'no_answer', lastAuthor: 'khaga' }))).toBe('needsPerson');
    expect(stateOf(conv({ previewNotice: 'unavailable', lastAuthor: 'khaga' }))).toBe('needsPerson');
    expect(stateOf(conv({ lastAuthor: 'khaga' }))).toBe('answered');
    expect(stateOf(conv())).toBe('withKhaga');
  });
});

describe('groupConversations and resolvedNew', () => {
  it('keeps the server order inside each section', () => {
    const list = [ticket('new', { id: 'a' }), ticket('pending', { id: 'b' }), conv({ id: 'c', status: 'resolved' }), ticket('open', { id: 'd' }),
      conv({ id: 'e', lastAuthor: 'khaga' })];
    const g = groupConversations(list);
    expect(g.waiting.map((c) => c.id)).toEqual(['b']);
    expect(g.open.map((c) => c.id)).toEqual(['a', 'd']);
    expect(g.resolved.map((c) => c.id)).toEqual(['c', 'e']);
  });
  it('counts only unread resolved rows', () => {
    expect(resolvedNew([conv({ status: 'resolved', unread: true }), conv({ status: 'resolved' }), ticket('pending', { unread: true })])).toBe(1);
  });
});

describe('filterConversations', () => {
  const list = [
    ticket('pending', { id: 'a', subject: 'Invoice is wrong', topic: 'billing', ticketKey: 'CS-0004' }),
    ticket('new', { id: 'b', subject: 'Broken send button', topic: 'broken', ticketKey: 'CS-0005', preview: 'It spins forever' }),
    conv({ id: 'c', status: 'resolved', subject: 'How do tags work', topic: 'question' }),
    conv({ id: 'd', subject: 'Teammate thing', own: false, authorName: 'Ravi' }),
  ];
  const ids = (f: Partial<typeof NO_FILTER>) => filterConversations(list, { ...NO_FILTER, ...f }).map((c) => c.id);
  it('filters by status, topic and scope', () => {
    expect(ids({})).toEqual(['a', 'b', 'c', 'd']);
    expect(ids({ status: 'waiting' })).toEqual(['a']);
    expect(ids({ status: 'open' })).toEqual(['b', 'd']);
    expect(ids({ status: 'resolved' })).toEqual(['c']);
    expect(ids({ topic: 'billing' })).toEqual(['a']);
    expect(ids({ scope: 'mine' })).toEqual(['a', 'b', 'c']);
  });
  it('matches the query against subject, ticket key in any case, preview and author name', () => {
    expect(ids({ query: 'invoice' })).toEqual(['a']);
    expect(ids({ query: '  cs-0004 ' })).toEqual(['a']);
    expect(ids({ query: 'SPINS' })).toEqual(['b']);
    expect(ids({ query: 'ravi' })).toEqual(['d']);
    expect(ids({ query: '   ' })).toEqual(['a', 'b', 'c', 'd']);
  });
  it('returns a new array and leaves the input alone', () => {
    const before = list.map((c) => c.id);
    const out = filterConversations(list, NO_FILTER);
    expect(out).not.toBe(list);
    expect(list.map((c) => c.id)).toEqual(before);
  });
});

describe('pickRecent', () => {
  it('takes waiting first, then open, then any, then none', () => {
    expect(pickRecent([conv({ id: 'r', status: 'resolved' }), ticket('new', { id: 'o' }), ticket('pending', { id: 'w' })])?.id).toBe('w');
    expect(pickRecent([conv({ id: 'r', status: 'resolved' }), ticket('new', { id: 'o' })])?.id).toBe('o');
    expect(pickRecent([conv({ id: 'r', status: 'resolved' })])?.id).toBe('r');
    expect(pickRecent([])).toBeNull();
  });
});

describe('raisedFrom, threadNotes, threadFiles', () => {
  it('is empty without notes or files', () => {
    expect(raisedFrom([msg()])).toBeNull();
    expect(threadNotes([msg()])).toEqual([]);
    expect(threadFiles([msg()])).toEqual([]);
  });
  it('reads the first member message with a note, and keeps the order', () => {
    const messages = [
      msg({ id: '1', author: 'staff', annotations: [note('n0', '/x')] }),
      msg({ id: '2', attachments: [file('f1')] }),
      msg({ id: '3', annotations: [note('n1', '/contacts', ['Contacts', 'People', 'Contacts table']), note('n2', '/inbox')], attachments: [file('f2')] }),
      msg({ id: '4', annotations: [note('n3', '/deals')] }),
    ];
    expect(raisedFrom(messages)).toEqual({ path: '/contacts', crumbs: ['Contacts', 'People', 'Contacts table'] });
    expect(raisedFrom([msg({ annotations: [note('n', '/a')] })])).toEqual({ path: '/a', crumbs: [] });
    expect(threadNotes(messages).map((a) => a.id)).toEqual(['n0', 'n1', 'n2', 'n3']);
    expect(threadFiles(messages).map((f) => f.id)).toEqual(['f1', 'f2']);
  });
});
