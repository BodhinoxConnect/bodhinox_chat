'use client';

// Chat tabs (A03, 205): up to six chats above the thread, on wide screens. A tab is an id and its row; the thread loads
// only the open one, and typed text is kept by the inbox (TypedText in message-composer.tsx).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Bdi } from '@/components/ui/bdi';
import { createClient } from '@/lib/data/client';
import { CONVERSATION_SELECT, normalizeConversation } from '@/lib/inbox/conversations';
import { inScope, type InboxScope } from '@/lib/inbox/inbox-scope';
import { cn } from '@/lib/utils';
import type { Conversation } from '@/types';
import { conversationChannel } from './channel-badge';
import { ChannelGlyph } from './channel-glyph';
import { readChatTabs, storeChatTabs, TABS_MAX } from './chat-tabs-storage';

/** The rows of these chats, or null when they could not be read. A chat the member may no longer see is not among them. */
export async function readTabRows(ids: readonly string[], scope: InboxScope): Promise<Conversation[] | null> {
  try {
    const { data, error } = await createClient().from('conversations').select(CONVERSATION_SELECT).in('id', [...ids]);
    if (error || !data) return null;
    return (data as Conversation[]).map(normalizeConversation).filter((row) => inScope(scope, row));
  } catch {
    return null;
  }
}

export interface ChatTabs {
  ids: readonly string[];
  /** The tabs whose chat is known, in their order. */
  rows: Conversation[];
  /** False when all six are taken. */
  add: (conversation: Conversation) => boolean;
  remove: (id: string) => void;
  /** Keeps the newest state of a chat that has a tab. */
  keep: (conversation: Conversation) => void;
  /** Reads the rows again, soon: tabs of chats that are gone close. */
  check: () => void;
}

/** `storageKey` null: no tabs. `onGone`: chats that were deleted or that the member may no longer see. */
export function useChatTabs({ storageKey, scope, conversations, resyncToken, onGone }: {
  storageKey: string | null;
  scope: InboxScope;
  conversations: readonly Conversation[];
  resyncToken: number;
  onGone: (ids: string[]) => void;
}): ChatTabs {
  const [open, setOpen] = useState<{ key: string | null; ids: string[] }>({ key: null, ids: [] });
  if (open.key !== storageKey) setOpen({ key: storageKey, ids: storageKey ? readChatTabs(storageKey) : [] });
  const ids = open.ids;
  const [known, setKnown] = useState<ReadonlyMap<string, Conversation>>(() => new Map());
  const now = useRef({ ids, onGone });
  useEffect(() => {
    now.current = { ids, onGone };
  });
  useEffect(() => {
    if (open.key) storeChatTabs(open.key, open.ids);
  }, [open]);

  const remove = useCallback((id: string) => setOpen((prev) => (prev.ids.includes(id) ? { ...prev, ids: prev.ids.filter((one) => one !== id) } : prev)), []);
  const add = useCallback((conversation: Conversation) => {
    const taken = now.current.ids;
    if (taken.includes(conversation.id)) return true;
    if (!storageKey || taken.length >= TABS_MAX) return false;
    setKnown((prev) => new Map(prev).set(conversation.id, conversation));
    setOpen((prev) => (prev.ids.includes(conversation.id) ? prev : { ...prev, ids: [...prev.ids, conversation.id].slice(0, TABS_MAX) }));
    return true;
  }, [storageKey]);
  const keep = useCallback((conversation: Conversation) => {
    if (now.current.ids.includes(conversation.id)) setKnown((prev) => new Map(prev).set(conversation.id, conversation));
  }, []);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const check = useCallback(() => {
    clearTimeout(timer.current);
    // Several changes come together: one request.
    timer.current = setTimeout(async () => {
      const asked = now.current.ids;
      if (!asked.length) return;
      const found = await readTabRows(asked, scope);
      if (!found) return;
      setKnown((prev) => new Map([...prev, ...found.map((row) => [row.id, row] as const)]));
      const gone = asked.filter((id) => !found.some((row) => row.id === id));
      if (!gone.length) return;
      gone.forEach(remove);
      now.current.onGone(gone);
    }, 300);
  }, [remove, scope]);
  useEffect(() => () => clearTimeout(timer.current), []);
  // After a load, and whenever the inbox catches up (the tab is shown again, the connection is back).
  useEffect(() => {
    if (storageKey) check();
  }, [storageKey, resyncToken, check]);

  const rows = useMemo(
    () => ids.flatMap((id) => conversations.find((row) => row.id === id) ?? known.get(id) ?? []),
    [ids, conversations, known]
  );
  return { ids, rows, add, remove, keep, check };
}

export function ChatTabStrip({ rows, activeId, showChannel = false, nameOf, onSelect, onClose }: {
  rows: readonly Conversation[];
  activeId: string | null;
  /** In the inbox of all channels. */
  showChannel?: boolean;
  nameOf: (conversation: Conversation) => string;
  onSelect: (conversation: Conversation) => void;
  /** `byKeyboard`: the button that had the focus is gone, so the focus needs a new place. */
  onClose: (id: string, byKeyboard: boolean) => void;
}) {
  const t = useTranslations('FindTools.tabs');
  return (
    // A list and not a "tablist": each tab has its own Close button, and an open chat need not have a tab.
    <ul aria-label={t('label')} data-chat-tabs className="border-border bg-card flex h-10 shrink-0 items-center gap-1 border-b px-2">
      {rows.map((row) => {
        const active = row.id === activeId;
        const unread = !active && (row.unread_count > 0 || row.unread_for_me === true);
        const name = nameOf(row);
        return (
          <li
            key={row.id}
            data-chat-tab={row.id}
            className={cn('group/tab flex h-8 max-w-52 min-w-0 flex-1 items-center rounded-lg transition-colors duration-150', active ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground')}
          >
            <button
              type="button"
              data-chat-tab-open
              aria-current={active || undefined}
              aria-keyshortcuts="Delete"
              title={name}
              onClick={() => onSelect(row)}
              onKeyDown={(event) => {
                if (event.key !== 'Delete') return;
                event.preventDefault();
                onClose(row.id, true);
              }}
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg ps-2 text-start text-[13px] font-medium focus-visible:outline-2"
            >
              {showChannel && <ChannelGlyph channel={conversationChannel(row)} className="size-3.5 shrink-0" />}
              <span className="truncate"><Bdi>{name}</Bdi></span>
              {unread && <><span aria-hidden className="bg-primary size-2 shrink-0 rounded-full" /><span className="sr-only">{t('unread')}</span></>}
            </button>
            <button
              type="button"
              data-chat-tab-close
              aria-label={t('close', { name })}
              title={t('close', { name })}
              onClick={(event) => onClose(row.id, event.detail === 0)}
              className="hover:bg-foreground/10 mx-0.5 grid size-6 shrink-0 place-items-center rounded-md focus-visible:outline-2 pointer-coarse:size-8"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
