'use client';

/**
 * The conversation as a live log. It follows new messages only when the reader is already at the
 * bottom; otherwise a "New messages" button appears.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { ChatItem } from './chat-state';
import { MessageItem } from './message-item';

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function MessageList({ items, onRetry, onRenewFile }: {
  items: ChatItem[]; onRetry?: (clientId: string) => void; onRenewFile?: (id: string) => Promise<string | null>;
}) {
  const t = useTranslations('WebchatWidget');
  const ref = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [behind, setBehind] = useState(false);
  const count = items.length;

  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
    else setBehind(true);
  }, [count]);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atBottom.current) setBehind(false);
  };

  // A photo takes its height only once it has loaded.
  const onLoad = () => {
    const el = ref.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  };

  const jump = () => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setBehind(false);
  };

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={ref} onScroll={onScroll} onLoadCapture={onLoad} className="h-full overflow-y-auto px-4 py-4" role="log" aria-live="polite"
        aria-relevant="additions" aria-label={t('title')} data-testid="webchat-log">
        {count === 0
          ? <p className="mt-6 text-center text-sm text-muted-foreground">{t('empty')}</p>
          : <ul className="flex flex-col gap-3">{items.map((item) => (
            <MessageItem key={item.clientId ?? item.id} item={item} onRetry={onRetry} onRenewFile={onRenewFile} />))}</ul>}
      </div>
      {behind && (
        <button type="button" onClick={jump}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-foreground px-3 py-1.5 text-xs font-medium text-background shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {t('newMessages')}
        </button>
      )}
    </div>
  );
}
