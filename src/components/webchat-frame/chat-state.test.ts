// v1.2-w4: the chat frame's conversation state never shows a message twice and counts unread right.
import { describe, expect, it } from 'vitest';
import { chatReducer, cursorOf, initialChat, unreadCount, type ChatState } from './chat-state';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';
const row = (id: string, from: 'visitor' | 'team', at: string, text = 'x') => ({ id, from, text, at });
const run = (state: ChatState, ...actions: Parameters<typeof chatReducer>[1][]) => actions.reduce(chatReducer, state);

describe('chatReducer', () => {
  it('maps the server id onto a queued message', () => {
    const s = run(initialChat(), { type: 'queued', clientId: 'c1', text: 'hi', at: 't0' }, { type: 'sendOk', clientId: 'c1', id: A, at: 't1' });
    expect(s.items).toEqual([{ id: A, clientId: 'c1', from: 'visitor', text: 'hi', at: 't1', state: 'sent' }]);
  });

  it('drops the local copy when a poll already delivered the id', () => {
    let s = run(initialChat(), { type: 'queued', clientId: 'c1', text: 'hi', at: 't0' }, { type: 'sendFailed', clientId: 'c1' });
    s = run(s, { type: 'polled', rows: [row(A, 'visitor', 't1', 'hi')] }, { type: 'retry', clientId: 'c1' }, { type: 'sendOk', clientId: 'c1', id: A, at: 't1' });
    expect(s.items.filter((item) => item.id === A)).toHaveLength(1);
    expect(s.items).toHaveLength(1);
  });

  it('holds unknown visitor rows while a send is in flight and releases them after', () => {
    let s = run(initialChat(), { type: 'queued', clientId: 'c1', text: 'hi', at: 't0' }, { type: 'polled', rows: [row(A, 'visitor', 't1', 'hi'), row(B, 'team', 't2')] });
    expect(s.items.map((item) => item.id)).toEqual([B, null]);
    expect(s.held).toHaveLength(1);
    s = chatReducer(s, { type: 'sendOk', clientId: 'c1', id: A, at: 't1' });
    expect(s.held).toHaveLength(0);
    expect(s.items.filter((item) => item.id === A)).toHaveLength(1);
    // A held row that is another visitor message (sent from another tab) is shown once the send settles.
    s = run(s, { type: 'queued', clientId: 'c2', text: 'again', at: 't3' }, { type: 'polled', rows: [row(C, 'visitor', 't3', 'other tab')] });
    expect(s.items.some((item) => item.id === C)).toBe(false);
    s = chatReducer(s, { type: 'sendFailed', clientId: 'c2' });
    expect(s.items.some((item) => item.id === C)).toBe(true);
  });

  it('shows one sent message when the server stored a send whose answer was lost', () => {
    const queued = { type: 'queued', clientId: 'c1', text: 'hi', at: '2026-12-15T10:00:00.000Z' } as const;
    const stored = { type: 'polled', rows: [row(A, 'visitor', '2026-12-15T10:00:01.000Z', 'hi')] } as const;
    const failed = { type: 'sendFailed', clientId: 'c1' } as const;
    const one = [{ id: A, clientId: 'c1', from: 'visitor', text: 'hi', at: '2026-12-15T10:00:01.000Z', state: 'sent' }];
    // The poll arrives while the send is in flight, or after it failed.
    const during = run(initialChat(), queued, { type: 'polled', rows: [...stored.rows] }, failed);
    expect(during.items).toEqual(one);
    expect(during.held).toEqual([]);
    expect(run(initialChat(), queued, failed, { type: 'polled', rows: [...stored.rows] }).items).toEqual(one);
  });

  it('never takes an older message with the same text for a failed send', () => {
    const s = run(initialChat(), { type: 'queued', clientId: 'c1', text: 'hi', at: '2026-12-15T10:00:00.000Z' },
      { type: 'polled', rows: [row(A, 'visitor', '2026-12-14T10:00:00.000Z', 'hi')] }, { type: 'sendFailed', clientId: 'c1' });
    expect(s.items.map((item) => [item.id, item.state])).toEqual([[A, 'sent'], [null, 'failed']]);
  });

  it('keeps the same clientId through failed and retry', () => {
    const s = run(initialChat(), { type: 'queued', clientId: 'c1', text: 'hi', at: 't0' }, { type: 'sendFailed', clientId: 'c1' });
    expect(s.items[0]).toMatchObject({ clientId: 'c1', state: 'failed' });
    expect(chatReducer(s, { type: 'retry', clientId: 'c1' }).items[0]).toMatchObject({ clientId: 'c1', state: 'sending' });
  });

  it('de-duplicates overlapping poll pages', () => {
    const s = run(initialChat(), { type: 'polled', rows: [row(A, 'team', 't1'), row(B, 'team', 't2')] },
      { type: 'polled', rows: [row(B, 'team', 't2'), row(C, 'visitor', 't3')] });
    expect(s.items.map((item) => item.id)).toEqual([A, B, C]);
  });

  it('counts only team rows while closed and resets on open', () => {
    let s = chatReducer(initialChat(), { type: 'polled', rows: [row(A, 'team', 't1'), row(B, 'visitor', 't2')] });
    expect(unreadCount(s)).toBe(1);
    s = chatReducer(s, { type: 'opened' });
    expect(unreadCount(s)).toBe(0);
    expect(s.readAt).toBe('t1');
    s = run(s, { type: 'closed' }, { type: 'polled', rows: [row(C, 'team', 't3')] });
    expect(unreadCount(s)).toBe(1);
    // While open, new team rows are read straight away.
    s = run(s, { type: 'opened' }, { type: 'polled', rows: [row('00000000-0000-4000-8000-00000000000d', 'team', 't4')] }, { type: 'closed' });
    expect(unreadCount(s)).toBe(0);
  });

  it('counts only replies newer than a stored read marker', () => {
    const s = chatReducer(initialChat('t1'), { type: 'polled', rows: [row(A, 'team', 't1'), row(B, 'team', 't2')] });
    expect(unreadCount(s)).toBe(1);
  });

  it('uses the last polled id as the cursor, never a message it sent itself', () => {
    expect(cursorOf(initialChat())).toBeNull();
    const s = run(initialChat(), { type: 'polled', rows: [row(A, 'team', 't1'), row(B, 'team', 't2')] }, { type: 'queued', clientId: 'c', text: 'x', at: 't9' });
    expect(cursorOf(s)).toBe(B);
    // A reply stored before this send but not polled yet must still come with the next poll.
    const sent = chatReducer(s, { type: 'sendOk', clientId: 'c', id: C, at: 't9' });
    expect(cursorOf(sent)).toBe(B);
    expect(cursorOf(chatReducer(sent, { type: 'polled', rows: [] }))).toBe(B);
    const lost = chatReducer(sent, { type: 'cursorLost' });
    expect(cursorOf(lost)).toBeNull();
    expect(lost.items).toEqual(sent.items);
  });
});

describe('files (v1.2-w5)', () => {
  const file = (url: string) => ({ url, name: 'image.png', mime: 'image/png' });
  const row = (url: string) => ({ id: 'm1', from: 'visitor' as const, text: 'image.png', at: '2027-01-01T00:00:00.000Z', file: file(url) });

  it('keeps a listed file, and takes the fresh link and name of a sent one without adding rows', () => {
    let state = chatReducer(initialChat(), { type: 'polled', rows: [{ ...row('u0'), id: 'm0', from: 'team' }] });
    expect(state.items[0].file?.url).toBe('u0');
    state = chatReducer(state, { type: 'queued', clientId: 'c1', text: 'holiday.png', at: '1', file: { url: null, name: 'holiday.png', mime: 'image/png' } });
    state = chatReducer(state, { type: 'sendOk', clientId: 'c1', id: 'm1', at: '2' });
    expect(state.items[1].file?.url).toBeNull();
    const cursor = state.cursor;
    state = chatReducer(state, { type: 'refreshed', rows: [row('u1'), { ...row('u9'), id: 'unknown' }] });
    expect(state.items).toHaveLength(2);
    expect(state.items[1]).toMatchObject({ text: 'image.png', file: { url: 'u1' } });
    expect(state.cursor).toBe(cursor);
  });

  it('a failed text never adopts a file row with the same text', () => {
    let state = chatReducer(initialChat(), { type: 'queued', clientId: 'c1', text: 'image.png', at: '2027-01-01T00:00:00.000Z' });
    state = chatReducer(state, { type: 'sendFailed', clientId: 'c1' });
    state = chatReducer(state, { type: 'polled', rows: [row('u1')] });
    expect(state.items).toHaveLength(2);
  });
});

describe('[v1.5-i] chips', () => {
  it('carries the chips of an AI answer, and none otherwise', () => {
    const s = run(initialChat(), { type: 'polled', rows: [{ ...row(A, 'team', 't1'), chips: ['Yes', 'No'] }, row(B, 'team', 't2')] });
    expect(s.items[0].chips).toEqual(['Yes', 'No']);
    expect(s.items[1]).not.toHaveProperty('chips');
  });
});

describe('[v1.5-j] ai', () => {
  it('marks AI answers, and nothing else', () => {
    const s = run(initialChat(), { type: 'polled', rows: [{ ...row(A, 'team', 't1'), ai: true }, row(B, 'team', 't2')] });
    expect(s.items[0].ai).toBe(true);
    expect(s.items[1]).not.toHaveProperty('ai');
  });
});
