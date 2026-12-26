'use client';

// A01 (246): the member's starred messages of the open chat, read once per chat (never per message).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '@/types';
import { fetchStars, putStar, STARS_CHANGED, type StarredMessage } from './chat-tools-api';

const MAX_PAGES = 10;
type Loaded = { conversationId: string; rows: StarredMessage[]; status: 'ready' | 'error' };

const rowOf = (message: Message): StarredMessage => ({
  message_id: message.id,
  conversation_id: message.conversation_id,
  starred_at: new Date().toISOString(),
  created_at: message.created_at,
  sender_type: message.sender_type,
  content_type: message.content_type,
  text: message.content_text ?? null,
  deleted: false,
  channel: '',
  contact_name: null,
});

/**
 * `conversationId` null (the switch off, or no chat): nothing is asked for. `goneRevision` grows when a message of the
 * chat was hidden or deleted: the stars are read again, also while the panel is closed. `onError`: a star was not saved.
 */
export function useChatStars(conversationId: string | null, resyncToken: number, goneRevision: number, onError: () => void) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reloads, setReloads] = useState(0);
  // Counts the member's own changes: a list read before one of them would undo it on screen.
  const changes = useRef(0);
  const busy = useRef(new Set<string>());
  const onErrorRef = useRef(onError);
  useEffect(() => { onErrorRef.current = onError; });

  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    const before = changes.current;
    void (async () => {
      try {
        const rows: StarredMessage[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < MAX_PAGES; page++) {
          const next = await fetchStars(conversationId, cursor);
          if (cancelled) return;
          rows.push(...next.messages);
          cursor = next.next_cursor;
          if (!cursor) break;
        }
        if (changes.current === before) setLoaded({ conversationId, rows, status: 'ready' });
        else setReloads((n) => n + 1);
      } catch {
        // A failed refresh keeps the stars on screen.
        if (!cancelled) setLoaded((prev) => (prev?.conversationId === conversationId && prev.status === 'ready' ? prev : { conversationId, rows: [], status: 'error' }));
      }
    })();
    return () => { cancelled = true; };
  }, [conversationId, resyncToken, goneRevision, reloads]);

  useEffect(() => {
    if (!conversationId) return;
    const onChanged = () => setReloads((n) => n + 1);
    window.addEventListener(STARS_CHANGED, onChanged);
    return () => window.removeEventListener(STARS_CHANGED, onChanged);
  }, [conversationId]);

  const current = conversationId && loaded?.conversationId === conversationId ? loaded : null;
  const ids = useMemo(() => new Set(current?.rows.map((row) => row.message_id)), [current]);

  const change = useCallback(async (row: StarredMessage, starred: boolean) => {
    if (busy.current.has(row.message_id)) return;
    busy.current.add(row.message_id);
    changes.current += 1;
    const apply = (on: boolean) => setLoaded((prev) => {
      const rows = prev?.conversationId === row.conversation_id ? prev.rows.filter((r) => r.message_id !== row.message_id) : [];
      if (prev && prev.conversationId !== row.conversation_id) return prev;
      return { conversationId: row.conversation_id, status: prev?.status ?? 'ready',
        rows: on ? [...rows, row].sort((a, b) => b.starred_at.localeCompare(a.starred_at)) : rows };
    });
    apply(starred);
    try {
      await putStar(row.message_id, starred);
    } catch {
      apply(!starred);
      onErrorRef.current();
    } finally {
      changes.current += 1;
      busy.current.delete(row.message_id);
    }
  }, []);

  const reload = useCallback(() => setReloads((n) => n + 1), []);
  return {
    rows: current?.rows ?? [],
    ids,
    status: current?.status ?? ('loading' as const),
    reload,
    star: (message: Message) => void change(rowOf(message), true),
    unstar: (messageId: string) => {
      const row = current?.rows.find((r) => r.message_id === messageId);
      if (row) void change(row, false);
    },
  };
}
