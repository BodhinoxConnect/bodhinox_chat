'use client';

/**
 * A chat's photo or PDF (v1.2-w5), opened in a new tab through its signed link. A link that expired is
 * renewed first (`onRenew` lists the messages again); a photo that cannot load falls back to a link
 * with its name. While a file has no link yet (it is being sent) only its name shows.
 */
import { useState, type MouseEvent } from 'react';
import { FileText, ImageIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { isImageFile, linkExpired, type ItemFile } from './file-link';

export function MessageFile({ id, file, caption, onRenew }: {
  id: string | null; file: ItemFile; caption: string | null; onRenew?: (id: string) => Promise<string | null>;
}) {
  const t = useTranslations('WebchatWidget');
  const [broken, setBroken] = useState<string | null>(null);
  const image = isImageFile(file);
  const Icon = image ? ImageIcon : FileText;
  const named = (
    <span className="flex min-w-0 items-center gap-2">
      <Icon className="size-4 shrink-0" aria-hidden /><span className="min-w-0 break-all">{file.name}</span>
    </span>
  );
  if (!file.url) return named;
  const url = file.url;
  const showImage = image && broken !== url;

  const open = (event: MouseEvent) => {
    if (!id || !onRenew || !linkExpired(url, Date.now())) return;
    event.preventDefault();
    // The tab opens inside the click: Safari and Firefox block one opened after the request.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    void onRenew(id).then((fresh) => { if (tab) tab.location.href = fresh ?? url; });
  };
  return (
    <a href={url} target="_blank" rel="noopener noreferrer nofollow" onClick={open} data-testid="webchat-file"
      className={cn('block focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        !showImage && 'underline underline-offset-2')}>
      {showImage ? (
        // A signed, short-lived link: next/image would cache it past its life.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt={caption ?? t('photo')} className="max-h-64 min-h-12 min-w-12 max-w-full rounded-xl object-contain"
          onError={() => { setBroken(url); if (id) void onRenew?.(id); }} />
      ) : named}
      <span className="sr-only"> {t('linkNewTab')}</span>
    </a>
  );
}
