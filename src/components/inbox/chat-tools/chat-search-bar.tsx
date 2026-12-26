'use client';

// A01 (219): search inside the open chat. The words live here, so typing never renders the messages again.
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2, Search, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { fetchSearchPage, type SearchFailure } from '../search/search-request';

/** Long enough that steady typing stays under the server's 30 searches a minute. */
const DEBOUNCE_MS = 600;

export interface ChatHits { query: string; ids: string[]; cursor: string | null; total: number; capped: boolean }

/** Where Enter (+1, the next older hit) or Shift+Enter (-1) leads: a loaded hit, the next page first, or nowhere. */
export function searchMove(hits: Pick<ChatHits, 'ids' | 'cursor'>, index: number, step: 1 | -1): 'load' | number | null {
  const target = index + step;
  if (target < 0) return null;
  if (target < hits.ids.length) return target;
  return hits.cursor ? 'load' : null;
}

export const chatSearchUrl = (conversationId: string, q: string, cursor: string | null) =>
  `/api/inbox/search?${new URLSearchParams({ conversation_id: conversationId, q, limit: '50', ...(cursor ? { cursor } : {}) })}`;

const BUTTON = 'text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 focus-visible:outline-2 disabled:pointer-events-none disabled:opacity-40 pointer-coarse:size-11';

export function ChatSearchBar({ conversationId, onJump, onClose }: {
  conversationId: string;
  onJump: (messageId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations('ChatTools');
  const tSearch = useTranslations('InboxSearch');
  const [text, setText] = useState('');
  const [hits, setHits] = useState<ChatHits | null>(null);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SearchFailure | null>(null);
  const request = useRef<AbortController | null>(null);
  // The words last asked for, so Enter and the pause after typing never ask twice.
  const asked = useRef('');
  const input = useRef<HTMLInputElement>(null);
  const query = text.trim();
  const shown = hits && hits.query === query ? hits : null;

  const ask = async (cursor: string | null) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    asked.current = query;
    setBusy(true);
    setFailure(null);
    const page = await fetchSearchPage(chatSearchUrl(conversationId, query, cursor), controller.signal).catch(() => null);
    if (controller.signal.aborted) return;
    setBusy(false);
    if (!page?.ok) {
      if (!cursor) asked.current = '';
      setFailure(page?.failure ?? 'error');
      return;
    }
    const before = cursor && shown ? shown.ids : [];
    const ids = [...before, ...page.results.map((hit) => hit.message_id)];
    const total = cursor && shown ? shown.total : page.total ?? ids.length;
    setHits({ query, ids, cursor: page.nextCursor, total: Math.max(total, ids.length), capped: cursor && shown ? shown.capped : page.totalCapped === true });
    setIndex(before.length < ids.length ? before.length : Math.max(0, ids.length - 1));
    if (ids[before.length]) onJump(ids[before.length]);
  };

  useEffect(() => {
    if (!query) {
      request.current?.abort();
      asked.current = '';
      setBusy(false);
      return;
    }
    const timer = setTimeout(() => {
      if (asked.current !== query) void ask(null);
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // ask reads the words of this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);
  useEffect(() => {
    input.current?.focus();
    return () => request.current?.abort();
  }, []);

  const go = (step: 1 | -1) => {
    if (!query) return;
    if (!shown) {
      if (asked.current !== query) void ask(null);
      return;
    }
    const target = searchMove(shown, index, step);
    if (target === 'load') {
      if (!busy) void ask(shown.cursor);
    } else if (target !== null) {
      setIndex(target);
      onJump(shown.ids[target]);
    }
  };

  const status = !query ? '' : failure ? tSearch(failure === 'rate_limited' ? 'rateLimited' : 'failed')
    : !shown ? (busy ? tSearch('searching') : '')
    : shown.ids.length === 0 ? t('search.none')
    : t(shown.capped ? 'search.countCapped' : 'search.count', { index: index + 1, total: shown.total });

  return (
    <div
      role="search"
      data-chat-search
      // From its buttons too.
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      className="border-border bg-card flex shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5 border-b px-3 py-1.5 @md:px-4"
    >
      {busy ? <Loader2 className="text-primary size-4 shrink-0 animate-spin" aria-hidden /> : <Search className="text-muted-foreground size-4 shrink-0" aria-hidden />}
      <input
        ref={input}
        type="search"
        value={text}
        onChange={(event) => { setText(event.target.value); setFailure(null); }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            go(event.shiftKey ? -1 : 1);
          }
        }}
        placeholder={t('search.open')}
        aria-label={t('search.open')}
        maxLength={200}
        enterKeyHint="search"
        className="placeholder:text-muted-foreground h-8 min-w-24 flex-1 bg-transparent px-1.5 text-[14px] outline-none! pointer-coarse:h-11 pointer-coarse:text-base [&::-webkit-search-cancel-button]:hidden"
      />
      <span role="status" data-chat-search-count className={failure ? 'text-destructive text-xs' : 'text-muted-foreground text-xs tabular-nums'}>{status}</span>
      {/* Newest first: up leads to older messages, as the chat is read. */}
      <button type="button" className={BUTTON} onClick={() => go(1)} disabled={!shown || searchMove(shown, index, 1) === null} aria-label={t('search.next')} title={t('search.next')}>
        <ChevronUp className="size-4" aria-hidden />
      </button>
      <button type="button" className={BUTTON} onClick={() => go(-1)} disabled={!shown || searchMove(shown, index, -1) === null} aria-label={t('search.previous')} title={t('search.previous')}>
        <ChevronDown className="size-4" aria-hidden />
      </button>
      <button type="button" className={BUTTON} onClick={onClose} aria-label={t('search.close')} title={t('search.close')}>
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
