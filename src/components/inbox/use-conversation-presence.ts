'use client';

// v1.1-f (INBOX_COLLISION_ENABLED): beats POST /api/presence/conversation while the inbox is open
// and answers who else has the open chat (others) and which chats another member has open (busy).
// enabled false (switch off): no effect, no timer, no request; empty constants are returned.
// Failures degrade quietly (never a toast): a 404 stops the hook for this mount (switch turned off),
// any other failure clears the state and the next beat tries again.
import { useCallback, useEffect, useRef, useState } from 'react';

import { authFetch } from '@/lib/auth/client';
import {
  BEAT_MS,
  TYPING_FRESH_SECONDS,
  shouldPingTyping,
  type PresenceOther,
  type PresenceResponse,
  type PresenceState,
} from '@/lib/inbox/conversation-presence-shared';

const ENDPOINT = '/api/presence/conversation';
const NO_OTHERS: PresenceOther[] = [];
const NO_BUSY: ReadonlySet<string> = new Set<string>();
const noop = () => {};

export interface ConversationPresence {
  others: PresenceOther[];
  busy: ReadonlySet<string>;
  notifyTyping: () => void;
  stopTyping: () => void;
}

function post(conversationId: string | null, state: PresenceState, keepalive = false) {
  return authFetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversation_id: conversationId, state }),
    keepalive,
  });
}

export function useConversationPresence({
  enabled,
  conversationId,
  canType,
}: {
  enabled: boolean;
  conversationId: string | null;
  canType: boolean;
}): ConversationPresence {
  // Others are kept with the chat they belong to, so a chat change shows nobody until its first answer.
  const [seen, setSeen] = useState<{ id: string | null; others: PresenceOther[] }>({ id: null, others: NO_OTHERS });
  const [busy, setBusy] = useState<ReadonlySet<string>>(NO_BUSY);
  const stoppedRef = useRef(false);
  const currentRef = useRef<string | null>(conversationId);
  const lastTypingRef = useRef(0);

  const clear = useCallback(() => {
    setSeen({ id: null, others: NO_OTHERS });
    setBusy(NO_BUSY);
  }, []);

  const send = useCallback(
    async (id: string | null, state: PresenceState) => {
      if (stoppedRef.current) return;
      try {
        const res = await post(id, state);
        if (currentRef.current !== id) return; // an answer for a chat that is no longer open
        if (res.status === 404) {
          stoppedRef.current = true;
          clear();
          return;
        }
        if (!res.ok) {
          clear();
          return;
        }
        const data = (await res.json()) as PresenceResponse;
        if (currentRef.current !== id) return;
        setSeen({ id, others: Array.isArray(data.others) ? data.others : NO_OTHERS });
        setBusy(new Set(Array.isArray(data.busy) ? data.busy : []));
      } catch {
        if (currentRef.current === id) clear();
      }
    },
    [clear]
  );

  useEffect(() => {
    if (!enabled) return;
    currentRef.current = conversationId;
    lastTypingRef.current = 0;
    const beat = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void send(conversationId, 'viewing');
    };
    beat();
    const timer = setInterval(beat, BEAT_MS);
    const onVisible = () => {
      if (!document.hidden) beat();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      if (conversationId !== null && !stoppedRef.current) {
        // Best effort: the row is ignored after 20 s anyway.
        post(conversationId, 'left', true).catch(() => {});
      }
    };
  }, [enabled, conversationId, send]);

  const notifyTyping = useCallback(() => {
    if (!enabled || !canType || conversationId === null || stoppedRef.current) return;
    const now = Date.now();
    if (!shouldPingTyping(lastTypingRef.current, now)) return;
    lastTypingRef.current = now;
    void send(conversationId, 'typing');
  }, [enabled, canType, conversationId, send]);

  const stopTyping = useCallback(() => {
    if (!enabled || conversationId === null || stoppedRef.current) return;
    if (Date.now() - lastTypingRef.current > TYPING_FRESH_SECONDS * 1000) return;
    lastTypingRef.current = 0;
    void send(conversationId, 'stopped');
  }, [enabled, conversationId, send]);

  if (!enabled) return { others: NO_OTHERS, busy: NO_BUSY, notifyTyping: noop, stopTyping: noop };
  const others = seen.id !== null && seen.id === conversationId ? seen.others : NO_OTHERS;
  return { others, busy, notifyTyping, stopTyping };
}
