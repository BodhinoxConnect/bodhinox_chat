'use client';

import { useTranslations } from 'next-intl';

export function AwayNotice({ text }: { text?: string | null }) {
  const t = useTranslations('WebchatWidget');
  return (
    <p role="status" className="border-b border-border bg-muted/60 px-4 py-2 text-sm break-words whitespace-pre-wrap text-foreground" data-testid="webchat-away">
      {text ?? t('away')}
    </p>
  );
}
