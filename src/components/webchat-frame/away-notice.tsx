'use client';

import { useTranslations } from 'next-intl';

export function AwayNotice() {
  const t = useTranslations('WebchatWidget');
  return (
    <p role="status" className="border-b border-border bg-muted/60 px-4 py-2 text-sm text-foreground" data-testid="webchat-away">
      {t('away')}
    </p>
  );
}
