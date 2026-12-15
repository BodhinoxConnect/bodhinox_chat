'use client';

import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

export function FrameHeader({ onClose }: { onClose?: () => void }) {
  const t = useTranslations('WebchatWidget');
  return (
    <header className="flex min-h-14 items-center justify-between gap-3 border-b border-border px-4 py-2">
      <h1 className="truncate text-[17px] font-semibold text-foreground">{t('title')}</h1>
      {onClose && (
        <Button type="button" variant="ghost" size="icon" aria-label={t('close')} onClick={onClose} data-testid="webchat-close">
          <X className="size-5" aria-hidden />
        </Button>
      )}
    </header>
  );
}
