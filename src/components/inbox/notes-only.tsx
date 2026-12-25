'use client';

import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { isTempMessage } from '@/lib/inbox/optimistic-messages';
import type { Message } from '@/types';

/** What the thread looked like when "Show notes only" was turned on. */
interface NotesOnlyStart { conversationId: string | null; jumpNonce: number | null; sending: ReadonlySet<string> }

const sendingIds = (messages: readonly Pick<Message, 'id'>[]) => new Set(messages.filter(isTempMessage).map((m) => m.id));

/**
 * v3.0-b: the open thread shows only the team's notes; never kept. The mode ends by itself when the chat changes, when
 * the member sends the customer something (else its sending or failed state and Retry would be hidden, inviting a second
 * send) and when a jump to a message is asked for. Adding a note keeps it on.
 */
export function useNotesOnly({ on, conversationId, messages, jumpNonce, scrollRef, followBottomRef }: {
  /** The server has the feature on. */
  on: boolean;
  conversationId: string | null;
  messages: readonly Pick<Message, 'id'>[];
  jumpNonce: number | null;
  scrollRef: RefObject<HTMLElement | null>;
  followBottomRef: RefObject<boolean>;
}) {
  const [start, setStart] = useState<NotesOnlyStart | null>(null);
  const ended = start !== null && (
    !on || start.conversationId !== conversationId ||
    (jumpNonce !== null && jumpNonce !== start.jumpNonce) ||
    messages.some((m) => isTempMessage(m) && !start.sending.has(m.id))
  );
  // Ended while rendering, not in an effect: the messages are back in the same paint, before a jump looks for one.
  if (ended) setStart(null);
  const showNotesOnly = start !== null && !ended;

  // Back to the messages: at the newest one, not at the short notes list's position. A jump scrolls by itself.
  const shownWithNonce = useRef<{ nonce: number | null } | null>(null);
  useLayoutEffect(() => {
    if (showNotesOnly) {
      shownWithNonce.current = { nonce: jumpNonce };
      return;
    }
    const before = shownWithNonce.current;
    shownWithNonce.current = null;
    if (!before || (jumpNonce !== null && jumpNonce !== before.nonce)) return;
    followBottomRef.current = true;
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [showNotesOnly, jumpNonce, scrollRef, followBottomRef]);

  return {
    showNotesOnly,
    showAll: () => setStart(null),
    toggle: () => setStart(showNotesOnly || !on ? null : { conversationId, jumpNonce, sending: sendingIds(messages) }),
  };
}

/** Says that messages are hidden, with the way back. */
export function NotesOnlyBar({ onShowAll }: { onShowAll: () => void }) {
  const t = useTranslations('Inbox.messageThread');
  return (
    <div className="border-border bg-muted/40 flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-xs" data-thread-notes-only-bar>
      <span className="text-muted-foreground">{t('notesOnlyBar')}</span>
      <button type="button" onClick={onShowAll} className="text-primary rounded-md px-2 py-1 font-medium hover:underline pointer-coarse:min-h-11">
        {t('showAllMessages')}
      </button>
    </div>
  );
}
