import { describe, expect, it } from 'vitest';
import type { Message, QuickReply } from '@/types';
import { isUsableQuickReply, quickReplyPreview } from '@/lib/inbox/quick-reply-preview';
import { matchQuickReplies, slashQuery } from './composer-extras';
import { parseLocationForm } from './location-dialog';
import { buildTimeline, steppedInMessages, type TimelineItem } from './message-thread';
import { contactSearchTerm } from './new-message-dialog';
import type { ConversationNoteView } from './notes/notes-panel';
import type { HandlingEvent } from '@/lib/inbox/handling-history';
import type { CallListItem } from '@/lib/calls/call-list';
import { buildFolderEntries, isFolderValue } from './inbox-folder-bar';

const qr = (id: string, title: string, text: string): QuickReply => ({
  id, account_id: 'a', user_id: 'u', title, kind: 'text', content_text: text, created_at: '', updated_at: '',
});

describe('slash quick replies', () => {
  it('reads a slash command only while the draft is one word after /', () => {
    expect(slashQuery('/')).toBe('');
    expect(slashQuery('/Ord')).toBe('ord');
    expect(slashQuery('/ord now')).toBeNull();
    expect(slashQuery('hello /ord')).toBeNull();
  });

  it('puts name prefixes first, then names or text containing the query, at most 8', () => {
    const items = [qr('1', 'thanks', 'Thank you for the order'), qr('2', 'order', 'Your order shipped'), qr('3', 'hours', 'We open at 9')];
    expect(matchQuickReplies(items, 'ord').map((q) => q.id)).toEqual(['2', '1']);
    expect(matchQuickReplies(items, '').map((q) => q.id)).toEqual(['1', '2', '3']);
    expect(matchQuickReplies(Array.from({ length: 12 }, (_, i) => qr(String(i), `r${i}`, 'x')), '')).toHaveLength(8);
  });

  it('finds a reply with a file by its caption or file name, and leaves out one whose file is gone (S12)', () => {
    const media = { type: 'document' as const, url: '/api/media/object?bucket=chat-media&key=k', filename: 'price-list.pdf' };
    const file: QuickReply = { ...qr('4', 'Prices', ''), kind: 'media', content_text: null, media };
    expect(quickReplyPreview(file)).toBe('price-list.pdf');
    expect(quickReplyPreview({ ...file, content_text: 'New prices' })).toBe('New prices');
    expect(matchQuickReplies([file], 'list').map((q) => q.id)).toEqual(['4']);
    expect([file, { ...file, media: null }, qr('5', 'a', 'b')].map(isUsableQuickReply)).toEqual([true, false, true]);
  });
});

describe('location form', () => {
  it('accepts a point in range with optional name and address, and a comma decimal', () => {
    expect(parseLocationForm({ name: ' Store ', address: '', latitude: '17,41', longitude: '78.44' }))
      .toEqual({ ok: true, location: { latitude: 17.41, longitude: 78.44, name: 'Store' } });
  });

  it('names the wrong field', () => {
    expect(parseLocationForm({ name: '', address: '', latitude: '', longitude: '1' })).toEqual({ ok: false, field: 'latitude' });
    expect(parseLocationForm({ name: '', address: '', latitude: '1', longitude: '200' })).toEqual({ ok: false, field: 'longitude' });
  });
});

describe('new message contact search', () => {
  it('strips pattern characters', () => {
    expect(contactSearchTerm('  50%_off (vip), \\x ')).toBe('50off vip x');
  });
});

describe('thread timeline', () => {
  const msg = (id: string, at: string) => ({ id, created_at: at, conversation_id: 'c', sender_type: 'customer', content_type: 'text', status: 'read' }) as Message;
  const note = (id: string, at: string) => ({ id, conversation_id: 'c', author_id: 'u', body: 'n', mentions: [], created_at: at, edited_at: null }) as ConversationNoteView;

  const idOf = (i: TimelineItem) =>
    i.kind === 'note' ? i.note.id : i.kind === 'event' ? i.event.id : i.kind === 'call' ? i.call.id : i.kind === 'call_permission' ? i.event.id : i.message.id;
  const call = (id: string, at: string) => ({ id, started_at: at, status: 'missed', direction: 'inbound' }) as CallListItem;

  it('places calls by time among messages, holds back older ones, and changes nothing without calls', () => {
    const messages = [msg('m1', '2026-11-13T10:00:00Z'), msg('m2', '2026-11-13T10:05:00Z')];
    const calls = [call('c2', '2026-11-13T10:06:00Z'), call('c1', '2026-11-13T10:02:00Z'), call('old', '2026-11-12T09:00:00Z')];
    expect(buildTimeline(messages, [], true, [], calls).map(idOf)).toEqual(['m1', 'c1', 'm2', 'c2']);
    expect(buildTimeline(messages, [], false, [], calls).map(idOf)).toEqual(['old', 'm1', 'c1', 'm2', 'c2']);
    expect(buildTimeline(messages, [], false, [], [])).toEqual(buildTimeline(messages, [], false));
  });

  it('places replies about calls by time, and changes nothing without them', () => {
    const messages = [msg('m1', '2026-11-13T10:00:00Z'), msg('m2', '2026-11-13T10:05:00Z')];
    const reply = { id: 'p1', kind: 'granted', source: 'user_action', at: '2026-11-13T10:02:00Z', is_permanent: true, expires_at: null } as const;
    expect(buildTimeline(messages, [], false, [], [], [reply]).map(idOf)).toEqual(['m1', 'p1', 'm2']);
    expect(buildTimeline(messages, [], false, [], [], undefined)).toEqual(buildTimeline(messages, [], false));
  });

  it('merges notes among messages by time', () => {
    const items = buildTimeline(
      [msg('m1', '2026-11-13T10:00:00Z'), msg('m2', '2026-11-13T10:05:00Z')],
      [note('n2', '2026-11-13T10:06:00Z'), note('n1', '2026-11-13T10:02:00Z')],
      false
    );
    expect(items.map(idOf)).toEqual(['m1', 'n1', 'm2', 'n2']);
  });

  it('holds back notes older than the loaded history', () => {
    const items = buildTimeline([msg('m1', '2026-11-13T10:00:00Z')], [note('old', '2026-11-12T09:00:00Z')], true);
    expect(items.map((i) => i.kind)).toEqual(['message']);
    expect(buildTimeline([msg('m1', '2026-11-13T10:00:00Z')], [note('old', '2026-11-12T09:00:00Z')], false)).toHaveLength(2);
  });

  const event = (id: string, at: string): HandlingEvent => ({ id, kind: 'assigned', from: null, to: { id: 'u', name: 'Asha' }, actor: null, at });

  it('places system events by time among messages and notes', () => {
    const items = buildTimeline(
      [msg('m1', '2026-11-13T10:00:00Z'), msg('m2', '2026-11-13T10:05:00Z')],
      [note('n1', '2026-11-13T10:03:00Z')],
      false,
      [event('e2', '2026-11-13T10:06:00Z'), event('e1', '2026-11-13T10:01:00Z')]
    );
    expect(items.map(idOf)).toEqual(['m1', 'e1', 'n1', 'm2', 'e2']);
  });

  it('holds back system events older than the loaded history', () => {
    const items = buildTimeline([msg('m1', '2026-11-13T10:00:00Z')], [], true, [event('old', '2026-11-12T09:00:00Z')]);
    expect(items.map((i) => i.kind)).toEqual(['message']);
  });
});

describe('stepped-in replies', () => {
  const reply = (id: string, at: string, sender: string) => ({ id, created_at: at, conversation_id: 'c', sender_type: 'agent', sender_id: sender, content_type: 'text', status: 'sent' }) as Message;
  const assign = (at: string, to: string | null): HandlingEvent => ({ id: at, kind: to ? 'assigned' : 'unassigned', from: null, to: to ? { id: to, name: to } : null, actor: null, at });
  const events = [assign('2026-11-13T10:00:00Z', 'farah'), assign('2026-11-13T11:00:00Z', null)];

  it('marks the first reply of each run by a teammate who is not the assignee', () => {
    const marked = steppedInMessages([
      reply('before', '2026-11-13T09:00:00Z', 'rohit'),
      reply('own', '2026-11-13T10:01:00Z', 'farah'),
      reply('r1', '2026-11-13T10:02:00Z', 'rohit'),
      reply('r2', '2026-11-13T10:03:00Z', 'rohit'),
      reply('own2', '2026-11-13T10:04:00Z', 'farah'),
      reply('r3', '2026-11-13T10:05:00Z', 'rohit'),
      reply('after', '2026-11-13T11:01:00Z', 'rohit'),
    ], events);
    expect([...marked.keys()]).toEqual(['r1', 'r3']);
    expect(marked.get('r1')).toEqual({ ownerId: 'farah', ownerName: 'farah' });
  });

  it('marks nothing without assignment history', () => {
    expect(steppedInMessages([reply('r1', '2026-11-13T10:02:00Z', 'rohit')], []).size).toBe(0);
  });
});

describe('inbox folders', () => {
  const names = { all: 'All', unassigned: 'Unassigned', mine: 'Mine', reminders: 'Reminders', myTeam: 'My team' };

  it('offers All and Unassigned with the list counts, and nothing else without folder data', () => {
    const entries = buildFolderEntries({ names, views: { all: 12, unassigned: 3, mine: 2 }, hasFolders: false, hasTeam: false });
    expect(entries).toEqual([
      { value: 'all', label: 'All', count: 12 },
      { value: 'unassigned', label: 'Unassigned', count: 3 },
    ]);
  });

  it('adds Mine, Reminders (one per conversation), My team (no count) and each label with its conversations', () => {
    const entries = buildFolderEntries({
      names,
      views: { all: 12, unassigned: 3, mine: 2 },
      hasFolders: true,
      hasTeam: true,
      reminders: [
        { conversation_id: 'c1', remind_at: '2026-12-05T10:00:00Z', kind: 'reminder' },
        { conversation_id: 'c1', remind_at: '2026-12-06T10:00:00Z', kind: 'snooze' },
        { conversation_id: 'c2', remind_at: '2026-12-05T10:00:00Z', kind: 'reminder' },
      ],
      labels: [{ id: 'L1', name: 'VIP', color: 'amber' }, { id: 'l2', name: 'Refund', color: 'red' }],
      links: [
        { conversation_id: 'c1', label_id: 'L1' },
        { conversation_id: 'c2', label_id: 'L1' },
        { conversation_id: 'c1', label_id: 'L1' },
      ],
    });
    expect(entries.map((e) => [e.value, e.count])).toEqual([
      ['all', 12],
      ['unassigned', 3],
      ['mine', 2],
      ['reminders', 2],
      ['my-team', undefined],
      ['label-l1', 2],
      ['label-l2', 0],
    ]);
    expect(isFolderValue(entries, 'label-l1')).toBe(true);
    expect(isFolderValue(entries, 'unread')).toBe(false);
  });
});
