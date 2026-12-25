'use client';

// A local, approximate preview of the ad being made in Create ad: the feed
// card, or the full-screen story / WhatsApp Status shape. It updates as the
// admin types. It is drawn here from the form's own values (no Meta call), so
// it is a guide to how the text and image fit, not Meta's exact rendering.

import { useState } from 'react';
import { ImageIcon, MessageCircle, Share2, ThumbsUp } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Handset } from '@/components/flows/phone-frame';
import { cn } from '@/lib/utils';
import { safePictureUrl } from './ad-image';
import { PANE_PHONE, PANE_PHONE_SPACE } from './step-panes';

export type PreviewShape = 'feed' | 'story' | 'status';

export interface AdPreviewProps {
  pageName: string | null;
  primaryText: string;
  headline: string;
  description: string;
  /** A local blob: URL (or https URL) of the image or video thumbnail. */
  imageUrl: string | null;
  ctaLabel: string;
  /** Show the WhatsApp Status shape (click-to-WhatsApp and website ads). */
  allowStatus: boolean;
  /** The ad runs in WhatsApp Status and Instagram Stories only: no feed shape. */
  onlyStatus?: boolean;
}

export function AdPreview({ pageName, primaryText, headline, description, imageUrl, ctaLabel, allowStatus, onlyStatus = false }: AdPreviewProps) {
  const t = useTranslations('Ads.preview');
  const [shape, setShape] = useState<PreviewShape>('feed');
  const shapes: PreviewShape[] = onlyStatus ? ['status', 'story'] : allowStatus ? ['feed', 'story', 'status'] : ['feed', 'story'];
  const current = shapes.includes(shape) ? shape : shapes[0];
  const name = pageName ?? t('yourPage');
  const media = imageUrl
    // A local preview of the chosen file (blob: URL) or the uploaded image.
    // eslint-disable-next-line @next/next/no-img-element
    ? <img src={safePictureUrl(imageUrl)} alt="" className="size-full object-cover" />
    : <span className="flex size-full items-center justify-center text-muted-foreground"><ImageIcon className="size-8" aria-hidden /></span>;

  return (
    <figure className="flex flex-col gap-3 lg:h-full" data-testid="ad-preview" aria-label={t('title')}>
      <figcaption className="sr-only">{t('title')}</figcaption>
      <div role="radiogroup" aria-label={t('shape')} className="mx-auto flex w-full max-w-[280px] gap-0.5 rounded-lg bg-muted p-0.5 lg:mx-0 lg:w-auto lg:me-7 lg:pointer-coarse:me-11">
        {shapes.map((s) => (
          <button key={s} type="button" role="radio" aria-checked={current === s} onClick={() => setShape(s)}
            className={cn('min-w-0 flex-1 truncate rounded-md px-2 py-1 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring',
              current === s ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
            {t(`shapes.${s}`)}
          </button>
        ))}
      </div>

      <div className={PANE_PHONE_SPACE}>
        {current === 'feed' ? (
          <Handset channel="instagram" bar="bg-card text-foreground" className={PANE_PHONE}>
            <div className="slim-scroll flex min-h-0 flex-1 flex-col overflow-y-auto bg-card text-[13px]">
              <div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-bold text-primary">{name.slice(0, 1).toUpperCase()}</span>
                <span className="min-w-0 leading-tight">
                  <span className="block truncate font-semibold text-foreground">{name}</span>
                  <span className="block text-xs text-muted-foreground">{t('sponsored')}</span>
                </span>
              </div>
              <p className="mx-3 mb-2 line-clamp-3 shrink-0 whitespace-pre-line text-foreground">{primaryText || <span className="text-muted-foreground">{t('textPlaceholder')}</span>}</p>
              <div className="aspect-square min-h-24 w-full bg-muted">{media}</div>
              <div className="flex shrink-0 flex-wrap items-center gap-2 bg-muted/60 px-3 py-2.5">
                <span className="min-w-0 flex-1 basis-28">
                  <span className="block truncate font-semibold text-foreground">{headline || t('headlinePlaceholder')}</span>
                  {description && <span className="block truncate text-xs text-muted-foreground">{description}</span>}
                </span>
                <span className="shrink-0 rounded-md bg-card px-2.5 py-1 text-xs font-semibold text-foreground">{ctaLabel}</span>
              </div>
              {/* The feed's own like, comment and share row. */}
              <div aria-hidden className="flex shrink-0 items-center justify-around border-b border-border px-3 py-2.5 text-muted-foreground">
                <ThumbsUp className="size-[18px]" /><MessageCircle className="size-[18px]" /><Share2 className="size-[18px]" />
              </div>
            </div>
          </Handset>
        ) : (
          <Handset channel="instagram" bar="bg-black text-white" className={PANE_PHONE}>
            <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl bg-neutral-900 text-[13px] text-white">
              <div className="absolute inset-0 opacity-90">{media}</div>
              <div className="absolute inset-x-0 top-0 flex items-center gap-2 bg-gradient-to-b from-black/60 to-transparent p-3 pb-6">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-white/25 text-xs font-bold">{name.slice(0, 1).toUpperCase()}</span>
                <span className="truncate font-semibold">{name}</span>
                <span className="shrink-0 text-xs text-white/80">· {t('sponsored')}</span>
              </div>
              <div className="absolute inset-x-0 bottom-0 space-y-2.5 bg-gradient-to-t from-black/75 to-transparent p-3 pt-10">
                <p className="line-clamp-3">{primaryText || t('textPlaceholder')}</p>
                <span className="block rounded-full bg-white py-2 text-center text-[13px] font-semibold text-neutral-900">{ctaLabel}</span>
              </div>
            </div>
          </Handset>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('note')}</p>
    </figure>
  );
}
