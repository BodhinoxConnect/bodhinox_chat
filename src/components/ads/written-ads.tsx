'use client';

// The ads Khaga wrote before (AD_WRITTEN_ADS_ENABLED, backlog 61), under the ad writer: what for, who asked and when. Open puts
// the texts back as cards, where they are used like new ones; that asks the AI nothing. Delete removes the texts only.

import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { authFetch } from '@/lib/auth/client';
import type { WrittenDto, WrittenFull } from '@/lib/meta-ads/written';

const URL_BASE = '/api/meta-ads/written';
const FEW = 5;

async function ask<T>(query: string, init?: RequestInit): Promise<T> {
  const res = await authFetch(`${URL_BASE}${query}`, { cache: 'no-store', ...init });
  const body = (await res.json().catch(() => ({}))) as { written?: T; error?: string };
  if (!res.ok) throw new Error(body.error ?? 'generic');
  return body.written as T;
}
export const fetchWritten = () => ask<WrittenDto[]>('');
export const fetchWrittenTexts = (id: string) => ask<WrittenFull>(`?id=${encodeURIComponent(id)}`);
export const removeWritten = (id: string) => ask<void>(`?id=${encodeURIComponent(id)}`, { method: 'DELETE' });

export function WrittenAds({ list, failed, busyId, onRetry, onOpen, onDelete }: {
  list: WrittenDto[] | null;
  failed: boolean;
  /** The one being opened or deleted. */
  busyId: string | null;
  onRetry: () => void;
  onOpen: (ad: WrittenDto) => void;
  onDelete: (ad: WrittenDto) => void;
}) {
  const t = useTranslations('Ads.writer.written');
  const tk = useTranslations('Ads.create.kinds');
  const format = useFormatter();
  const [all, setAll] = useState(false);
  if (failed) return <InlineError message={t('loadFailed')} onRetry={onRetry} />;
  if (!list?.length) return null;
  return (
    <section aria-labelledby="written-ads-title" data-testid="written-ads" className="mx-auto mt-8 w-full max-w-2xl space-y-3">
      <h3 id="written-ads-title" tabIndex={-1} className="outline-none text-[15px] font-semibold text-foreground">{t('title')}</h3>
      <ul className="divide-y divide-separator rounded-group border border-separator bg-card">
        {(all ? list : list.slice(0, FEW)).map((ad) => {
          const about = ad.about || t('untitled');
          return (
            <li key={ad.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
              <span className="min-w-0 flex-1 basis-48">
                <span className="block text-[15px] font-medium wrap-break-word text-foreground">{about}</span>
                <span className="block text-[13px] wrap-break-word text-muted-foreground">
                  {[tk(`${ad.kind}.title`), ad.byName, format.dateTime(new Date(ad.createdAt), { dateStyle: 'medium', timeStyle: 'short' })].filter(Boolean).join(' · ')}
                </span>
              </span>
              <span className="ms-auto flex shrink-0 items-center gap-1">
                <Button type="button" variant="outline" size="sm" className="pointer-coarse:min-h-11" aria-label={t('openLabel', { about })} disabled={busyId !== null} onClick={() => onOpen(ad)}>{t('open')}</Button>
                <Button type="button" variant="ghost" size="icon" className="size-8 text-muted-foreground pointer-coarse:size-11" aria-label={t('deleteLabel', { about })} disabled={busyId !== null}
                  onClick={() => onDelete(ad)}><Trash2 aria-hidden /></Button>
              </span>
            </li>
          );
        })}
      </ul>
      {list.length > FEW && !all && (
        <Button type="button" variant="ghost" size="sm" className="pointer-coarse:min-h-11" onClick={() => setAll(true)}>{t('showAll', { count: list.length })}</Button>
      )}
    </section>
  );
}
