// Sending page notes (note-send.ts): the topic and route the notes imply, batches of 5, the message text,
// the thread's topic, and the send routine against a fake API (hand-off on the team route, batches added
// to the same thread, failures that say what went, and the same clientRef for the same notes).
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { SUPPORT_LIMITS } from '@/lib/support/support-input';
import {
  NoteSendError, noteBatches, noteKind, notesMessage, notesRoute, notesTopic, sendNotes, threadTopic, type NoteSendApi, type SendableNote,
} from './note-send';
import { SupportApiError, type OutgoingMessage, type SupportThread } from './support-api';

type Kind = 'bug' | 'idea' | 'question' | null;
const note = (i: number, kind: Kind = 'bug', text = `Note ${i}`): SendableNote => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, note: text, details: kind === null ? {} : { report: { kind } },
});
const notes = (n: number, kind: Kind = 'bug') => Array.from({ length: n }, (_, i) => note(i + 1, kind));
const thread = (id: string) => ({ conversation: { id }, messages: [] }) as unknown as SupportThread;

describe('note topic and route', () => {
  it('counts a note without a kind as a bug', () => {
    expect(noteKind(note(1, null))).toBe('bug');
    expect(notesTopic([note(1, null)])).toBe('broken');
  });
  it('lets a bug win over a feature over a question', () => {
    expect(notesTopic([note(1, 'question'), note(2, 'idea'), note(3, 'bug')])).toBe('broken');
    expect(notesTopic([note(1, 'question'), note(2, 'idea')])).toBe('idea');
    expect(notesTopic([note(1, 'question')])).toBe('question');
  });
  it('sends up to 5 questions to Khaga and everything else to the team', () => {
    expect(notesRoute(notes(5, 'question'))).toBe('khaga');
    expect(notesRoute(notes(6, 'question'))).toBe('team');
    expect(notesRoute([note(1, 'question'), note(2, 'idea')])).toBe('team');
    expect(notesRoute([note(1, 'question'), note(2, 'bug')])).toBe('team');
    expect(notesRoute([note(1, null)])).toBe('team');
  });
});

describe('batches', () => {
  it('groups notes by 5, in order', () => {
    expect(noteBatches([])).toEqual([]);
    expect(noteBatches(notes(5)).map((b) => b.length)).toEqual([5]);
    expect(noteBatches(notes(6)).map((b) => b.length)).toEqual([5, 1]);
    const thirty = notes(30);
    const batches = noteBatches(thirty);
    expect(batches.map((b) => b.length)).toEqual([5, 5, 5, 5, 5, 5]);
    expect(batches.flat()).toEqual(thirty);
  });
});

describe('message text', () => {
  it('is the note for one note, numbered one-line notes for several', () => {
    expect(notesMessage([note(1, 'bug', 'The table\nis empty')])).toBe('The table\nis empty');
    expect(notesMessage([note(1, 'bug', 'First\nline'), note(2, 'bug', 'x'.repeat(500))]))
      .toBe(`1. First line\n2. ${'x'.repeat(199)}…`);
  });
  it('adds the extra line once, after a blank line', () => {
    expect(notesMessage([note(1)], '  Since Monday  ')).toBe('Note 1\n\nSince Monday');
    expect(notesMessage([note(1)], '   ')).toBe('Note 1');
    expect(notesMessage([note(1)], null)).toBe('Note 1');
  });
  it('never goes over the message limit and is never empty', () => {
    const five = Array.from({ length: 5 }, (_, i) => note(i + 1, 'bug', 'y'.repeat(1000)));
    expect(notesMessage(five, 'z'.repeat(300)).length).toBeLessThanOrEqual(SUPPORT_LIMITS.message);
    expect(notesMessage([note(1, 'bug', 'a'.repeat(1000))], 'b'.repeat(1500)).length).toBe(SUPPORT_LIMITS.message);
    expect(notesMessage([note(1, 'bug', '   ')])).not.toBe('');
  });
});

describe('thread topic', () => {
  const m = (author: 'member' | 'khaga', kinds: Kind[] | null) => ({
    author, annotations: kinds ? kinds.map((kind) => ({ report: kind ? { kind } : undefined })) as never : null,
  });
  it('is null without notes', () => {
    expect(threadTopic([])).toBeNull();
    expect(threadTopic([m('member', null), m('khaga', null)])).toBeNull();
  });
  it('comes from the member’s annotations only', () => {
    expect(threadTopic([m('member', ['question'])])).toBe('question');
    expect(threadTopic([m('member', ['question']), m('member', ['idea'])])).toBe('idea');
    expect(threadTopic([m('member', [null])])).toBe('broken');
    expect(threadTopic([m('khaga', ['bug']), m('member', ['question'])])).toBe('question');
  });
});

describe('sendNotes', () => {
  const page = { path: '/contacts', viewport: '1440x900' };
  const fake = (fail?: (call: number) => unknown) => {
    let call = 0;
    const api = {
      start: vi.fn(async (m: OutgoingMessage) => { call++; const e = fail?.(call); if (e) throw e; void m; return { id: 'T1', thread: thread('T1') }; }),
      send: vi.fn(async (id: string, m: OutgoingMessage) => { call++; const e = fail?.(call); if (e) throw e; void m; return { thread: thread(id) }; }),
    } satisfies NoteSendApi;
    return api;
  };
  const refs = () => {
    const map = new Map<string, string>();
    return (ids: string[]) => { const k = ids.join(','); if (!map.has(k)) map.set(k, `ref-${map.size + 1}`); return map.get(k)!; };
  };

  it('team route: starts with the hand-off and the first 5 notes, then adds the rest to the thread', async () => {
    const api = fake();
    const all = [...notes(5, 'question'), note(6, 'idea'), note(7, 'question')];
    const sent: string[][] = [];
    const r = await sendNotes(api, { notes: all, extra: 'More', page, threadId: null, refFor: refs(), onSent: (ids) => sent.push(ids) });
    expect(api.start).toHaveBeenCalledTimes(1);
    const first = api.start.mock.calls[0][0];
    expect(first.handoff).toEqual({ topic: 'idea', page });
    expect(first.draftIds).toEqual(all.slice(0, 5).map((n) => n.id));
    expect(first.attachmentIds).toEqual([]);
    expect(first.message.endsWith('\n\nMore')).toBe(true);
    expect(api.send).toHaveBeenCalledTimes(1);
    expect(api.send.mock.calls[0][0]).toBe('T1');
    expect(api.send.mock.calls[0][1]).toMatchObject({ draftIds: all.slice(5).map((n) => n.id), message: '1. Note 6\n2. Note 7' });
    expect(api.send.mock.calls[0][1]).not.toHaveProperty('handoff');
    expect(r).toEqual({ id: 'T1', thread: thread('T1'), sent: all.map((n) => n.id) });
    expect(sent).toEqual([all.slice(0, 5).map((n) => n.id), all.slice(5).map((n) => n.id)]);
  });

  it('Khaga route: starts without a hand-off', async () => {
    const api = fake();
    await sendNotes(api, { notes: notes(2, 'question'), page, threadId: null, refFor: refs() });
    expect(api.start.mock.calls[0][0]).not.toHaveProperty('handoff');
    expect(api.send).not.toHaveBeenCalled();
  });

  it('a failure on batch 2 says which thread and which notes went', async () => {
    const api = fake((call) => (call === 2 ? new SupportApiError(500, 'failed') : null));
    const all = notes(7);
    const error = await sendNotes(api, { notes: all, page, threadId: null, refFor: refs() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoteSendError);
    expect(error).toMatchObject({ code: 'failed', id: 'T1', sent: all.slice(0, 5).map((n) => n.id) });
    const first = await sendNotes(fake(() => new SupportApiError(400, 'invalid')), { notes: all, page, threadId: null, refFor: refs() })
      .catch((e: unknown) => e);
    expect(first).toMatchObject({ code: 'invalid', id: null, sent: [] });
    expect(await sendNotes(fake(() => new TypeError('network')), { notes: all, page, threadId: null, refFor: refs() }).catch((e: unknown) => e))
      .toMatchObject({ code: 'failed' });
  });

  it('a retry with the same notes reuses the same clientRef', async () => {
    const refFor = refs();
    const all = notes(3);
    const failing = fake(() => new SupportApiError(500, 'failed'));
    await sendNotes(failing, { notes: all, page, threadId: null, refFor }).catch(() => undefined);
    const api = fake();
    await sendNotes(api, { notes: all, page, threadId: null, refFor });
    expect(api.start.mock.calls[0][0].clientRef).toBe(failing.start.mock.calls[0][0].clientRef);
  });

  it('with a thread already started every batch is added to it, without the extra line again', async () => {
    const api = fake();
    const all = notes(6);
    await sendNotes(api, { notes: all, extra: 'Once', page, threadId: 'T9', refFor: refs() });
    expect(api.start).not.toHaveBeenCalled();
    expect(api.send.mock.calls.map((c) => c[0])).toEqual(['T9', 'T9']);
    expect(api.send.mock.calls.every((c) => !c[1].message.includes('Once'))).toBe(true);
  });
});

describe('test case id', () => {
  const fake = () => {
    const bodies: OutgoingMessage[] = [];
    const api: NoteSendApi = {
      start: async (m) => { bodies.push(m); return { id: 'T', thread: thread('T') }; },
      send: async (_id, m) => { bodies.push(m); return { thread: thread('T') }; },
    };
    return { api, bodies };
  };
  it('goes with every batch that carries a bug note, and only those', async () => {
    const { api, bodies } = fake();
    const list = [...notes(5, 'question'), note(6, 'bug'), note(7, 'idea')];
    await sendNotes(api, { notes: list, page: {}, threadId: null, refFor: (ids) => ids.join('|'), testCaseId: 'CON-PPL-01' });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toHaveProperty('testCaseId');
    expect(bodies[1].testCaseId).toBe('CON-PPL-01');
  });
  it('is left out without one', async () => {
    const { api, bodies } = fake();
    await sendNotes(api, { notes: notes(2), page: {}, threadId: null, refFor: () => 'r' });
    expect(bodies[0]).not.toHaveProperty('testCaseId');
  });
});
