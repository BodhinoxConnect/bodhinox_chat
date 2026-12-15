'use client';

// v1.1-f (INBOX_COLLISION_ENABLED): beats POST /api/presence/conversation while the inbox is open
// and answers who else has the open chat (others) and which chats another member has open (busy).
// enabled false (switch off): no effect, no timer, no request; empty constants are returned.
// Failures degrade quietly (never a toast). The route answers 404 both when the switch is off and
// when the open chat is no longer visible to this member (reassigned, merged, deleted, channel access
// changed). Only a 404 on a null beat (no chat) means the switch is off: that stops the hook for this
// mount. A 404 for a chat marks that chat dead (no more beats, typing or 'left' for it) and the hook
// keeps beating with no chat so the list's busy dots still update; opening another chat resets it.
// Any other failure clears the state and the next beat tries again.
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
  const deadRef = useRef<string | null>(null);
  const currentRef = useRef<string | null>(conversationId);
  const lastTypingRef = useRef(0);
  // The last pending request per chat, so 'left' is sent after it settles and cannot be overtaken.
  const pendingRef = useRef(new Map<string, Promise<unknown>>());

  const clear = useCallback(() => {
    setSeen({ id: null, others: NO_OTHERS });
    setBusy(NO_BUSY);
  }, []);

  const send = useCallback(
    async function go(id: string | null, state: PresenceState, forId: string | null = id): Promise<void> {
      if (stoppedRef.current) return;
      const request = post(id, state);
      if (id !== null) {
        const settled = request.catch(() => {});
        pendingRef.current.set(id, settled);
        void settled.then(() => {
          if (pendingRef.current.get(id) === settled) pendingRef.current.delete(id);
        });
      }
      try {
        const res = await request;
        if (currentRef.current !== forId) return; // an answer for a chat that is no longer open
        if (res.status === 404) {
          if (id === null) {
            stoppedRef.current = true; // only the switch can 404 a beat without a chat
            clear();
            return;
          }
          deadRef.current = id;
          setSeen({ id: null, others: NO_OTHERS });
          await go(null, 'viewing', forId);
          return;
        }
        if (!res.ok) {
          clear();
          return;
        }
        const data = (await res.json()) as PresenceResponse;
        if (currentRef.current !== forId) return;
        if (id !== null) setSeen({ id, others: Array.isArray(data.others) ? data.others : NO_OTHERS });
        setBusy(new Set(Array.isArray(data.busy) ? data.busy : []));
      } catch {
        if (currentRef.current === forId) clear();
      }
    },
    [clear]
  );

  useEffect(() => {
    if (!enabled) return;
    const pendingByChat = pendingRef.current;
    currentRef.current = conversationId;
    deadRef.current = null;
    lastTypingRef.current = 0;
    const beat = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const id = deadRef.current === conversationId ? null : conversationId;
      void send(id, 'viewing', conversationId);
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
      if (conversationId !== null && !stoppedRef.current && deadRef.current !== conversationId) {
        // Best effort, after any pending beat for this chat settles; the row is ignored after 20 s anyway.
        // Several tabs of one member share one row: closing the chat in one tab removes it until the
        // other tab's next beat (at most 8 s).
        const leave = () => post(conversationId, 'left', true).catch(() => {});
        const pending = pendingByChat.get(conversationId);
        if (pending) void pending.then(leave);
        else void leave();
      }
    };
  }, [enabled, conversationId, send]);

  const notifyTyping = useCallback(() => {
    if (!enabled || !canType || conversationId === null || stoppedRef.current) return;
    if (deadRef.current === conversationId) return;
    const now = Date.now();
    if (!shouldPingTyping(lastTypingRef.current, now)) return;
    lastTypingRef.current = now;
    void send(conversationId, 'typing');
  }, [enabled, canType, conversationId, send]);

  const stopTyping = useCallback(() => {
    if (!enabled || conversationId === null || stoppedRef.current) return;
    if (deadRef.current === conversationId) return;
    if (Date.now() - lastTypingRef.current > TYPING_FRESH_SECONDS * 1000) return;
    lastTypingRef.current = 0;
    void send(conversationId, 'stopped');
  }, [enabled, conversationId, send]);

  if (!enabled) return { others: NO_OTHERS, busy: NO_BUSY, notifyTyping: noop, stopTyping: noop };
  const others = seen.id !== null && seen.id === conversationId ? seen.others : NO_OTHERS;
  return { others, busy, notifyTyping, stopTyping };
}
