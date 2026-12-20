// v1.5-a: when the open chat reads its transcripts: a note that arrives, its row added later by the worker, a failed read,
// a request and a change of chat. React's hooks are a small stateful stand-in (the unit suite has no DOM), as in
// use-thread-spam.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type Slot = { value?: unknown; deps?: unknown[]; cleanup?: unknown; has?: boolean };
  const r = { slots: [] as Slot[], index: 0, queue: [] as (() => void)[] };
  const slot = () => (r.slots[r.index++] ??= {});
  const changed = (a?: unknown[], b?: unknown[]) => !a || !b || a.length !== b.length || a.some((v, k) => !Object.is(v, b[k]));
  const memo = (make: () => unknown, deps: unknown[]) => {
    const s = slot();
    if (changed(s.deps, deps)) { s.value = make(); s.deps = deps; }
    return s.value;
  };
  return {
    r, memo, authFetch: vi.fn(),
    useState(init: unknown) {
      const s = slot();
      if (!s.has) { s.value = init; s.has = true; }
      return [s.value, (v: unknown) => void (s.value = typeof v === 'function' ? (v as (p: unknown) => unknown)(s.value) : v)];
    },
    useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect(fn: () => unknown, deps: unknown[]) {
      const s = slot();
      if (!changed(s.deps, deps)) return;
      s.deps = deps;
      r.queue.push(() => { (s.cleanup as (() => void) | undefined)?.(); s.cleanup = fn(); });
    },
  };
});
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()),
  useEffect: h.useEffect, useState: h.useState, useCallback: h.useCallback, useMemo: h.memo }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import { POLL_LIMIT_MS, POLL_MS, shouldPoll, useThreadTranscripts, type TranscriptsAnswer } from './use-thread-transcripts';

// Called outside a component on purpose: the stand-in above plays React's part.
const runHook = useThreadTranscripts;
const NOW = Date.parse('2026-12-17T10:00:00Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const audio = (id: string, msAgo = 0) => ({ id, sender_type: 'customer', content_type: 'audio', created_at: at(msAgo) });
const row = (message_id: string, status: 'pending' | 'ready') => ({ message_id, status, text: status === 'ready' ? 'Hello' : null, language: null, error_code: null });
const answer = (rows: ReturnType<typeof row>[] = [], over: Partial<TranscriptsAnswer> = {}): TranscriptsAnswer =>
  ({ transcripts: rows, can_transcribe: true, can_translate: true, auto_transcribe: true, ...over });
function render(messages: ReturnType<typeof audio>[], chat: string | null = 'c') {
  h.r.index = 0;
  const out = runHook(chat, messages, 0);
  h.r.queue.splice(0).forEach((run) => run());
  return out;
}
const reply = (...answers: (TranscriptsAnswer | 'fails')[]) => answers.forEach((a) =>
  h.authFetch.mockImplementationOnce(async () => (a === 'fails' ? new Response(null, { status: 502 }) : Response.json(a))));
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  h.r.slots.length = 0;
  h.r.queue.length = 0;
  h.authFetch.mockReset().mockImplementation(async () => Response.json(answer()));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('useThreadTranscripts', () => {
  it('shows the text of a note that arrives in the open chat, though its row is added later', async () => {
    render([audio('old', 3_600_000)]);
    await pass(POLL_MS * 3);
    expect(h.authFetch).toHaveBeenCalledOnce();

    const messages = [audio('old', 3_600_000), audio('new')];
    reply(answer(), answer([row('new', 'pending')]), answer([row('new', 'ready')]));
    render(messages);
    await pass();
    expect(render(messages)?.byMessage.has('new')).toBe(false);
    await pass(POLL_MS);
    expect(render(messages)?.byMessage.get('new')?.status).toBe('pending');
    await pass(POLL_MS);
    expect(render(messages)?.byMessage.get('new')).toMatchObject({ status: 'ready', text: 'Hello' });
    await pass(POLL_LIMIT_MS);
    expect(h.authFetch).toHaveBeenCalledTimes(4);
  });

  it('goes on after a failed read', async () => {
    const messages = [audio('new')];
    reply(answer([row('new', 'pending')]), 'fails', answer([row('new', 'ready')]));
    render(messages);
    await pass(POLL_MS);
    expect(render(messages)?.byMessage.get('new')?.status).toBe('pending');
    await pass(POLL_MS);
    expect(render(messages)?.byMessage.get('new')?.status).toBe('ready');
  });

  it('gives up after two minutes when no row ever comes', async () => {
    render([audio('new')]);
    await pass(POLL_LIMIT_MS * 3);
    expect(h.authFetch.mock.calls.length).toBeLessThanOrEqual(POLL_LIMIT_MS / POLL_MS + 1);
  });

  it('stops for a chat that is left, and asks nothing while the switch is off', async () => {
    reply(answer([row('new', 'pending')]));
    render([audio('new')]);
    await pass();
    h.authFetch.mockClear();
    expect(render([], 'other')).toBeNull();
    await pass(POLL_MS * 5);
    expect(h.authFetch.mock.calls.map(([url]) => url)).toEqual(['/api/inbox/transcripts?conversation_id=other']);
    expect(render([audio('new')], null)).toBeNull();
    await pass(POLL_MS * 5);
    expect(h.authFetch).toHaveBeenCalledOnce();
  });

  it('shows a requested note as being written out at once, then follows it', async () => {
    const messages = [audio('old', 3_600_000)];
    render(messages);
    await pass();
    h.authFetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    expect(await render(messages)!.request('old')).toBeNull();
    reply(answer([row('old', 'pending')]), answer([row('old', 'ready')]));
    expect(render(messages)?.byMessage.get('old')?.status).toBe('pending');
    await pass(POLL_MS);
    expect(render(messages)?.byMessage.get('old')?.status).toBe('ready');
  });
});

it('reads again only while there is something to wait for', () => {
  const fresh = { id: 'new', createdAt: at(1_000) };
  expect(shouldPoll(null, fresh, NOW)).toBe(true);
  expect(shouldPoll(answer(), fresh, NOW)).toBe(true);
  expect(shouldPoll(answer([row('new', 'ready')]), fresh, NOW)).toBe(false);
  expect(shouldPoll(answer([row('other', 'pending')]), { id: 'new', createdAt: at(POLL_LIMIT_MS * 9) }, NOW)).toBe(true);
  expect(shouldPoll(answer(), { id: 'new', createdAt: at(POLL_LIMIT_MS) }, NOW)).toBe(false);
  // The workspace has voice notes as text off.
  expect(shouldPoll(answer([], { auto_transcribe: false }), fresh, NOW)).toBe(false);
});
