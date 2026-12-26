import { describe, expect, it } from 'vitest';
import type { Conversation } from '@/types';
import {
  DEFAULT_STRIP_MODE,
  STRIP_MAX,
  STRIP_MODES,
  isStripMode,
  pickStripItems,
  storedStripMode,
  stripContactName,
  stripPageCount,
} from './window-strip';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

let seq = 0;
function chat(over: Partial<Conversation> & { name?: string | null; phone?: string | null } = {}): Conversation {
  seq += 1;
  const { name = `Chat ${seq}`, phone = null, ...rest } = over;
  return {
    id: `00000000-0000-0000-0000-${String(seq).padStart(12, '0')}`,
    contact_id: `c${seq}`,
    status: 'open',
    unread_count: 0,
    last_message_at: hoursAgo(seq),
    contact: { id: `c${seq}`, name, phone } as Conversation['contact'],
    ...rest,
  } as Conversation;
}

const ids = (items: { conversation: Conversation }[]) => items.map((i) => i.conversation.id);

describe('strip modes', () => {
  it('knows the five modes and defaults to expiring', () => {
    expect(STRIP_MODES).toEqual(['expiring', 'recent', 'unread', 'mine', 'pinned']);
    expect(DEFAULT_STRIP_MODE).toBe('expiring');
    expect(isStripMode('unread')).toBe(true);
    expect(isStripMode('Unread')).toBe(false);
    expect(storedStripMode('nope')).toBeNull();
    expect(storedStripMode(null)).toBeNull();
    expect(storedStripMode('mine')).toBe('mine');
  });
});

describe('pickStripItems', () => {
  it('expiring: only chats waiting on a reply with an open window, closing soonest first', () => {
    const late = chat({ last_customer_message_at: hoursAgo(23) });
    const early = chat({ last_customer_message_at: hoursAgo(2) });
    const answered = chat({ last_customer_message_at: hoursAgo(3), last_reply_at: hoursAgo(1) });
    const closed = chat({ last_customer_message_at: hoursAgo(30) });
    const items = pickStripItems({ conversations: [early, answered, closed, late], pinned: [], mode: 'expiring', now: NOW, userId: 'u' });
    expect(ids(items)).toEqual([late.id, early.id]);
    expect(items[0].window!.remainingMs).toBe(3_600_000);
  });

  it('puts pins first, never twice, and caps the strip at ten in all', () => {
    const pins = Array.from({ length: 3 }, () => chat({ last_customer_message_at: hoursAgo(1) }));
    const others = Array.from({ length: 12 }, () => chat());
    const items = pickStripItems({ conversations: [...pins, ...others], pinned: pins, mode: 'recent', now: NOW, userId: 'u' });
    expect(items).toHaveLength(STRIP_MAX);
    expect(ids(items.slice(0, 3))).toEqual(ids(pins.map((conversation) => ({ conversation }))));
    expect(items.slice(0, 3).every((i) => i.pinned)).toBe(true);
    expect(items.slice(3).some((i) => i.pinned)).toBe(false);
    expect(new Set(ids(items)).size).toBe(STRIP_MAX);
  });

  it('keeps a pinned chat whose window has closed, without a window', () => {
    const pin = chat({ last_customer_message_at: hoursAgo(40) });
    const [item] = pickStripItems({ conversations: [], pinned: [pin], mode: 'expiring', now: NOW, userId: 'u' });
    expect(item).toMatchObject({ pinned: true, window: null });
  });

  it('recent: newest message first', () => {
    const old = chat({ last_message_at: hoursAgo(50) });
    const fresh = chat({ last_message_at: hoursAgo(0.1) });
    const none = chat({ last_message_at: undefined });
    expect(ids(pickStripItems({ conversations: [old, none, fresh], pinned: [], mode: 'recent', now: NOW, userId: 'u' }))).toEqual([fresh.id, old.id, none.id]);
  });

  it('unread: only unread chats, newest first', () => {
    const read = chat({ unread_count: 0, last_message_at: hoursAgo(0.1) });
    const a = chat({ unread_count: 2, last_message_at: hoursAgo(5) });
    const b = chat({ unread_count: 1, last_message_at: hoursAgo(1) });
    expect(ids(pickStripItems({ conversations: [read, a, b], pinned: [], mode: 'unread', now: NOW, userId: 'u' }))).toEqual([b.id, a.id]);
  });

  it('unread: also the chats the member marked for themselves (A01)', () => {
    const marked = { ...chat({ unread_count: 0, last_message_at: hoursAgo(1) }), unread_for_me: true };
    expect(ids(pickStripItems({ conversations: [marked, chat({ unread_count: 0 })], pinned: [], mode: 'unread', now: NOW, userId: 'u' }))).toEqual([marked.id]);
  });

  it('mine: only chats assigned to this member; none when signed out', () => {
    const mine = chat({ assigned_agent_id: 'me' });
    const theirs = chat({ assigned_agent_id: 'them' });
    const nobody = chat();
    expect(ids(pickStripItems({ conversations: [theirs, mine, nobody], pinned: [], mode: 'mine', now: NOW, userId: 'me' }))).toEqual([mine.id]);
    expect(pickStripItems({ conversations: [mine], pinned: [], mode: 'mine', now: NOW, userId: null })).toEqual([]);
  });

  it('pinned: the pins only', () => {
    const pin = chat();
    const other = chat({ unread_count: 3, last_customer_message_at: hoursAgo(1) });
    expect(ids(pickStripItems({ conversations: [other, pin], pinned: [pin], mode: 'pinned', now: NOW, userId: 'u' }))).toEqual([pin.id]);
  });
});

describe('stripPageCount', () => {
  it('is one page for up to five, two for up to ten', () => {
    expect([0, 1, 5, 6, 10].map(stripPageCount)).toEqual([1, 1, 1, 2, 2]);
  });
});

describe('stripContactName', () => {
  it('uses the name, else the number without making initials from digits, else nothing', () => {
    expect(stripContactName(chat({ name: '  Asha Rao ' }))).toEqual({ label: 'Asha Rao', hasName: true });
    expect(stripContactName(chat({ name: '\u202EAsha' }))).toEqual({ label: 'Asha', hasName: true });
    expect(stripContactName(chat({ name: null, phone: '+919876543210' }))).toEqual({ label: '+919876543210', hasName: false });
    expect(stripContactName(chat({ name: '', phone: null }))).toEqual({ label: null, hasName: false });
    expect(stripContactName({ ...chat(), contact: undefined })).toEqual({ label: null, hasName: false });
  });
});
