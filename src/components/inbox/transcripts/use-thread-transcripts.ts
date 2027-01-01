'use client';

// Loads the open chat's voice note transcripts: on opening it, when a customer's voice note arrives and on a resync; then
// every 3 seconds while one is being written out or should be about to, or a read failed, and the tab is visible, for at
// most 2 minutes. A failed read shows nothing.

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TranscriptView } from '@/lib/ai/transcribe/repo';
import { authFetch } from '@/lib/auth/client';
import type { ThreadTranscripts } from './context';

export const POLL_MS = 3_000;
export const POLL_LIMIT_MS = 120_000;

export interface TranscriptsAnswer { transcripts: TranscriptView[]; can_transcribe: boolean; can_translate: boolean; auto_transcribe: boolean }

export async function fetchTranscripts(conversationId: string): Promise<TranscriptsAnswer | null> {
  try {
    const res = await authFetch(`/api/inbox/transcripts?conversation_id=${encodeURIComponent(conversationId)}`, { cache: 'no-store' });
    const json = res.ok ? ((await res.json()) as TranscriptsAnswer) : null;
    return Array.isArray(json?.transcripts) ? json : null;
  } catch {
    return null;
  }
}

export async function requestTranscript(messageId: string): Promise<'limit' | 'memberLimit' | 'notAvailable' | 'requestFailed' | null> {
  try {
    const res = await authFetch(`/api/inbox/transcripts/${encodeURIComponent(messageId)}`, { method: 'POST' });
    if (res.ok) return null;
    const json = (await res.json().catch(() => null)) as { reason?: string; code?: string } | null;
    if (json?.code === 'member_limit') return 'memberLimit';
    return json?.reason === 'limit' ? 'limit' : json?.reason === 'not_available' ? 'notAvailable' : 'requestFailed';
  } catch {
    return 'requestFailed';
  }
}

/** Calls `read` every POLL_MS until it answers false (nothing more to wait for) or the time is up; skips hidden tabs. Returns the stop. */
export function pollWhilePending(read: () => Promise<boolean>, limitMs = POLL_LIMIT_MS): () => void {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;
  const next = () => {
    timer = setTimeout(async () => {
      if (stopped || Date.now() - startedAt > limitMs) return;
      const pending = document.visibilityState !== 'visible' || (await read());
      if (pending && !stopped) next();
    }, POLL_MS);
  };
  next();
  return () => { stopped = true; clearTimeout(timer); };
}

/**
 * Whether to read again: after a failed read (null), while a note is being written out, and while the newest one just
 * arrived and has no row yet (the worker adds it after its other steps for the message).
 */
export function shouldPoll(answer: TranscriptsAnswer | null, newest: { id: string; createdAt: string }, now: number): boolean {
  if (!answer || answer.transcripts.some((row) => row.status === 'pending')) return true;
  return answer.auto_transcribe === true
    && now - Date.parse(newest.createdAt) < POLL_LIMIT_MS
    && !answer.transcripts.some((row) => row.message_id === newest.id);
}

/** `conversationId` null: the switch is off or no chat is open, and nothing is fetched. */
export function useThreadTranscripts(
  conversationId: string | null,
  messages: readonly { id: string; sender_type: string; content_type: string; created_at: string }[],
  resyncToken: number,
): ThreadTranscripts | null {
  const [loaded, setLoaded] = useState<{ conversationId: string; answer: TranscriptsAnswer } | null>(null);
  // Bumped after a request, so a second round of polling starts.
  const [asked, setAsked] = useState(0);
  const newestVoiceNote = conversationId
    ? messages.findLast((m) => m.sender_type === 'customer' && m.content_type === 'audio')
    : undefined;
  const newestId = newestVoiceNote?.id;
  const newestAt = newestVoiceNote?.created_at ?? '';

  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    let stopPolling: (() => void) | undefined;
    const read = async () => {
      const answer = await fetchTranscripts(conversationId);
      if (cancelled) return false;
      if (answer) setLoaded({ conversationId, answer });
      return newestId !== undefined && shouldPoll(answer, { id: newestId, createdAt: newestAt }, Date.now());
    };
    void read().then((again) => { if (again && !cancelled) stopPolling = pollWhilePending(read); });
    return () => { cancelled = true; stopPolling?.(); };
  }, [conversationId, newestId, newestAt, resyncToken, asked]);

  const request = useCallback(async (messageId: string) => {
    const refused = await requestTranscript(messageId);
    if (!refused) {
      // Shown as being written out at once; the next read replaces it.
      setLoaded((current) => current && { ...current, answer: { ...current.answer, transcripts: [
        ...current.answer.transcripts.filter((row) => row.message_id !== messageId),
        { message_id: messageId, status: 'pending', text: null, language: null, error_code: null },
      ] } });
      setAsked((n) => n + 1);
    }
    return refused;
  }, []);

  return useMemo(() => loaded && loaded.conversationId === conversationId ? {
    conversationId,
    byMessage: new Map(loaded.answer.transcripts.map((row) => [row.message_id, row])),
    canTranscribe: loaded.answer.can_transcribe === true,
    canTranslate: loaded.answer.can_translate === true,
    request,
  } : null, [loaded, conversationId, request]);
}
