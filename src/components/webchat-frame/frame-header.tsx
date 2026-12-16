'use client';

import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

export function FrameHeader({ onClose, title, avatarUrl }: { onClose?: () => void; title?: string | null; avatarUrl?: string | null }) {
  const t = useTranslations('WebchatWidget');
  return (
    <header className="flex min-h-14 items-center justify-between gap-3 border-b border-border px-4 py-2">
      <div className="flex min-w-0 items-center gap-2.5">
        {/* eslint-disable-next-line @next/next/no-img-element -- a small public picture the app serves itself */}
        {avatarUrl && <img src={avatarUrl} alt="" width={32} height={32} className="size-8 shrink-0 rounded-full object-cover" data-testid="webchat-avatar" />}
        <h1 className="truncate text-[17px] font-semibold text-foreground">{title ?? t('title')}</h1>
      </div>
      {onClose && (
        <Button type="button" variant="ghost" size="icon" aria-label={t('close')} onClick={onClose} data-testid="webchat-close">
          <X className="size-5" aria-hidden />
        </Button>
      )}
    </header>
  );
}
