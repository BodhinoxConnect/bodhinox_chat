'use client';

// The automatic translation under a customer's message (v3.4-c), in the team language. It is customer text put through an AI: only ever
// plain text, so no formatting and no links. Renders nothing without the provider (the switch is off) or without a row.

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { useMessageTranslations } from './use-thread-translations';

export function MessageTranslation({ messageId }: { messageId: string }) {
  const t = useTranslations('InboxTranslations');
  const row = useMessageTranslations()?.byMessage.get(messageId);
  const textId = useId();
  const [hidden, setHidden] = useState(false);
  if (!row) return null;
  if (row.status === 'pending') return <p data-translation="pending" className="text-muted-foreground mt-1 text-xs">{t('translating')}</p>;
  if (!row.text) return null;
  return (
    <div data-translation="ready" className={cn(!hidden && 'border-foreground/15 mt-1.5 border-t pt-1.5')}>
      <div id={textId} hidden={hidden}>
        <p className="text-muted-foreground text-[11px] font-medium">{t('label')}</p>
        <p lang={row.language} dir={row.language === 'ar' ? 'rtl' : 'ltr'} className="text-sm break-words whitespace-pre-wrap">{row.text}</p>
      </div>
      <button type="button" aria-expanded={!hidden} aria-controls={textId} onClick={() => setHidden((v) => !v)}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 -mb-2 min-h-11 rounded-sm text-xs font-medium underline-offset-2 outline-none hover:underline focus-visible:ring-2 sm:mb-0 sm:min-h-6">
        {t(hidden ? 'show' : 'hide')}
      </button>
    </div>
  );
}
