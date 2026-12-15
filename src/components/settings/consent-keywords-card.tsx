'use client';

/**
 * Settings › Channels › WhatsApp / Instagram: the words that opt a contact out
 * of marketing (STOP) and back in (START). WhatsApp uses the built-in set
 * only, so it is shown read-only. Instagram adds the workspace's own words
 * (GET /api/instagram/consent-settings); they are edited on the Instagram
 * subscription page, which this card links to.
 */

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { GroupedListRow } from '@/components/ui/grouped-list';
import { authFetch } from '@/lib/auth/client';
import { BUILT_IN_OPT_IN, BUILT_IN_OPT_OUT } from '@/lib/contacts/consent';
import { channelPath } from '@/lib/channels/routes';
import type { Channel } from '@/types';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from './settings-row';

type Words = { optOut: string[]; optIn: string[] };

function WordRow({ label, builtIn, own }: { label: string; builtIn: readonly string[]; own: readonly string[] }) {
  return (
    <div className={`${SETTINGS_ROW_HAIRLINE} @container`}>
    <div className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-start sm:gap-4 @2xl:gap-6 @2xl:px-6 @2xl:py-5">
      <span className="w-40 shrink-0 pt-0.5 text-sm font-medium text-foreground @2xl:w-[calc(30%-0.9rem)] @2xl:text-base">{label}</span>
      <ul className="flex min-w-0 flex-1 flex-wrap gap-1.5">
        {builtIn.map((word) => (
          <li key={`b-${word}`} className="rounded-full bg-muted px-2.5 py-0.5 font-mono text-xs text-muted-foreground">{word}</li>
        ))}
        {own.map((word) => (
          <li key={`o-${word}`} className="rounded-full bg-primary-soft px-2.5 py-0.5 font-mono text-xs text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary">{word}</li>
        ))}
      </ul>
    </div>
    </div>
  );
}

export function ConsentKeywordsCard({ channel, className = 'mt-10' }: { channel: Channel; className?: string }) {
  const t = useTranslations('SettingsRedesign.consentKeywords');
  const [own, setOwn] = useState<Words>({ optOut: [], optIn: [] });

  // Instagram's own words; on failure (or Instagram off) the built-in set still shows.
  useEffect(() => {
    if (channel !== 'instagram') return;
    let live = true;
    authFetch('/api/instagram/consent-settings', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        const s = json?.settings;
        if (!live || !s) return;
        setOwn({
          optOut: Array.isArray(s.opt_out_keywords) ? s.opt_out_keywords : [],
          optIn: Array.isArray(s.opt_in_keywords) ? s.opt_in_keywords : [],
        });
      })
      .catch(() => {});
    return () => { live = false; };
  }, [channel]);

  return (
    <SettingsGroup id="consent-keywords" className={className} title={t('title')} footer={t(channel === 'instagram' ? 'instagramNote' : 'whatsappNote')}>
      <WordRow label={t('optOut')} builtIn={BUILT_IN_OPT_OUT} own={own.optOut} />
      <WordRow label={t('optIn')} builtIn={BUILT_IN_OPT_IN} own={own.optIn} />
      {channel === 'instagram' && (
        <GroupedListRow href={channelPath('instagram', 'subscription')} title={t('edit')} />
      )}
    </SettingsGroup>
  );
}
