'use client';

// The automatic translations of the open chat (v3.4-c): read when it opens, when a customer's message arrives and on a resync; then every
// 3 seconds while one is waiting, or should be about to, and the tab is visible, for at most a minute. A failed read shows nothing.
// Null, the default: the switch is off or the chat is not loaded, and the bubble and the menu show nothing.

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { TranslationView } from '@/lib/ai/auto-translate';
import { authFetch } from '@/lib/auth/client';
import { POLL_MS, pollWhilePending } from '../transcripts/use-thread-transcripts';

export const TRANSLATE_POLL_LIMIT_MS = 60_000;
/** What the server translates: CONTENT_TYPES of src/lib/ai/auto-translate.ts, which is server only. */
const TRANSLATED_TYPES = ['text', 'story_reply', 'image', 'video'];

export interface TranslationsAnswer { translations: TranslationView[]; auto_translate: boolean | null; active: boolean; can_change: boolean }
export interface ThreadTranslations {
  byMessage: ReadonlyMap<string, TranslationView>;
  /** The chat's own choice; null follows the workspace. */
  choice: boolean | null;
  /** What applies to the next message. */
  active: boolean;
  canChange: boolean;
  /** Saves the choice for this chat; what then applies, or null when it was not saved. */
  choose: (choice: boolean | null) => Promise<{ active: boolean } | null>;
}

const TranslationsContext = createContext<ThreadTranslations | null>(null);
export const TranslationsProvider = TranslationsContext.Provider;
export const useMessageTranslations = () => useContext(TranslationsContext);

/** The server answers 404 while the switch is off, and for a chat that is no longer the member's. Off only when it never answered. */
let server: 'unknown' | 'on' | 'off' = 'unknown';
/** For tests. */
export const forgetServer = () => { server = 'unknown'; };

/** 'gone' for a 404: nothing to ask for again. Null for a failed read. */
export async function fetchTranslations(conversationId: string): Promise<TranslationsAnswer | 'gone' | null> {
  try {
    const res = await authFetch(`/api/ai/translations?conversation=${encodeURIComponent(conversationId)}`, { cache: 'no-store' });
    if (res.status === 404) {
      if (server === 'unknown') server = 'off';
      return 'gone';
    }
    const json = res.ok ? ((await res.json()) as TranslationsAnswer) : null;
    if (!Array.isArray(json?.translations)) return null;
    server = 'on';
    return json;
  } catch {
    return null;
  }
}

/** Whether to read again: after a failed read, while one is waiting, and while the newest message just arrived and has no row yet. */
export function shouldPollTranslations(answer: TranslationsAnswer | 'gone' | null, newest: { id: string; createdAt: string } | null, now: number): boolean {
  if (answer === 'gone') return false;
  if (!answer || answer.translations.some((row) => row.status === 'pending')) return true;
  return answer.active && newest !== null && now - Date.parse(newest.createdAt) < TRANSLATE_POLL_LIMIT_MS
    && !answer.translations.some((row) => row.message_id === newest.id);
}

/** `conversationId` null while no chat is open or its messages are still loading: nothing is fetched. */
export function useThreadTranslations(
  conversationId: string | null,
  messages: readonly { id: string; sender_type: string; content_type: string; created_at: string }[],
  resyncToken: number,
): ThreadTranslations | null {
  const [loaded, setLoaded] = useState<{ conversationId: string; answer: TranslationsAnswer } | null>(null);
  // Bumped after a saved choice, so a read that started before it cannot bring the old one back.
  const [saved, setSaved] = useState(0);
  const newest = conversationId
    ? messages.findLast((m) => m.sender_type === 'customer' && TRANSLATED_TYPES.includes(m.content_type))
    : undefined;
  const newestId = newest?.id;
  const newestAt = newest?.created_at ?? '';

  useEffect(() => {
    if (!conversationId || server === 'off') return;
    let cancelled = false;
    let stopPolling: (() => void) | undefined;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const answer = await fetchTranslations(conversationId);
      if (cancelled) return false;
      if (answer === 'gone') setLoaded(null);
      else if (answer) setLoaded({ conversationId, answer });
      return shouldPollTranslations(answer, newestId ? { id: newestId, createdAt: newestAt } : null, Date.now());
    };
    void read().then((again) => {
      if (!again || cancelled) return;
      stopPolling = pollWhilePending(read, TRANSLATE_POLL_LIMIT_MS);
      // Nobody asks any more, so nothing may go on saying that it is being translated.
      giveUp = setTimeout(() => setLoaded((current) => current && { ...current,
        answer: { ...current.answer, translations: current.answer.translations.filter((row) => row.status !== 'pending') } }), TRANSLATE_POLL_LIMIT_MS + POLL_MS);
    });
    return () => { cancelled = true; stopPolling?.(); clearTimeout(giveUp); };
  }, [conversationId, newestId, newestAt, resyncToken, saved]);

  const choose = useCallback(async (choice: boolean | null) => {
    if (!conversationId) return null;
    try {
      const res = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/auto-translate`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ auto_translate: choice }),
      });
      if (!res.ok) return null;
      const { auto_translate, active } = (await res.json()) as Pick<TranslationsAnswer, 'auto_translate' | 'active'>;
      // The member may have opened another chat meanwhile.
      setLoaded((current) => (current?.conversationId === conversationId ? { ...current, answer: { ...current.answer, auto_translate, active } } : current));
      setSaved((n) => n + 1);
      return { active };
    } catch {
      return null;
    }
  }, [conversationId]);

  return useMemo(() => loaded && loaded.conversationId === conversationId ? {
    byMessage: new Map(loaded.answer.translations.map((row) => [row.message_id, row])),
    choice: loaded.answer.auto_translate,
    active: loaded.answer.active === true,
    canChange: loaded.answer.can_change === true,
    choose,
  } : null, [loaded, conversationId, choose]);
}
