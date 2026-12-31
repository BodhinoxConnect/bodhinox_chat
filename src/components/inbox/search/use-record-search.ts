'use client';

// A03 (195): people, private notes and tickets beside the message search (GET /api/inbox/search/records). A request of its
// own, so a slow one never holds the messages. The query and the answer are never logged.
import { useCallback, useEffect, useState } from 'react';
import { authFetch } from '@/lib/auth/client';
import type { RecordSearchResult } from '@/lib/inbox/record-search';

export type RecordFailure = 'error' | 'rate_limited' | 'timeout' | 'offline';
export type RecordAnswer = { ok: true; result: RecordSearchResult } | { ok: false; failure: RecordFailure };
export type RecordSearchState = { status: 'idle' } | { status: 'loading' } | { status: 'ready'; result: RecordSearchResult } | { status: 'failed'; failure: RecordFailure; retry: () => void };

const NONE: RecordSearchResult = { people: [], notes: [], tickets: [] };
const DEBOUNCE_MS = 300;

/** One search. Abort errors are thrown on, so a search that was typed over is dropped. */
export async function fetchRecords(query: string, signal: AbortSignal): Promise<RecordAnswer> {
  try {
    const res = await authFetch(`/api/inbox/search/records?${new URLSearchParams({ q: query })}`, { signal, cache: 'no-store' });
    // Nothing to search for (no letter or digit): no hits, not a fault.
    if (res.status === 400) return { ok: true, result: NONE };
    if (!res.ok) return { ok: false, failure: res.status === 429 ? 'rate_limited' : res.status === 503 ? 'timeout' : 'error' };
    return { ok: true, result: { ...NONE, ...((await res.json()) as Partial<RecordSearchResult>) } };
  } catch (error) {
    if (signal.aborted) throw error;
    return { ok: false, failure: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error' };
  }
}

/** The answer for `query` once typing pauses; an answer to an older query is never shown. Idle while empty or not `enabled`. */
export function useRecordSearch(query: string, enabled: boolean): RecordSearchState {
  const [answer, setAnswer] = useState<{ query: string; round: number; answer: RecordAnswer } | null>(null);
  const [round, setRound] = useState(0);
  const on = enabled && query !== '';
  useEffect(() => {
    if (!on) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchRecords(query, controller.signal).then(
        (next) => {
          if (!controller.signal.aborted) setAnswer({ query, round, answer: next });
        },
        () => undefined,
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [on, query, round]);
  const retry = useCallback(() => setRound((n) => n + 1), []);
  if (!on) return { status: 'idle' };
  if (!answer || answer.query !== query || answer.round !== round) return { status: 'loading' };
  return answer.answer.ok ? { status: 'ready', result: answer.answer.result } : { status: 'failed', failure: answer.answer.failure, retry };
}
