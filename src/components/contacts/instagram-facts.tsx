'use client';

// Stage 5 (5E): a contact's Instagram facts on the contact page and in the
// inbox panel: username, follows you, you follow them, verified, followers,
// Instagram subscription, last interaction and the messaging window. Read from
// stored facts through GET /api/contacts/{id}/identities (no Meta call on
// render). Hidden while Instagram is off or the contact has no Instagram identity.
import { useEffect, useState } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';

import { authFetch } from '@/lib/auth/client';
import type { InstagramFactsView } from '@/lib/contacts/instagram-facts';
import { cn } from '@/lib/utils';
import { BadgeCheck, Check, X } from 'lucide-react';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { identityLabel } from './contact-identities';

interface IdentityRow {
  id: string;
  username: string | null;
  display_name: string | null;
}

interface FactsResponse {
  enabled: boolean;
  identities: IdentityRow[];
  facts?: InstagramFactsView | null;
}

/** Subscribed unless they opted out on Instagram; a contact with no identity has no status. */
export function instagramStatus(hasIdentity: boolean, subscription: InstagramFactsView['subscription']): 'subscribed' | 'unsubscribed' | 'none' {
  if (subscription === 'opted_out') return 'unsubscribed';
  return hasIdentity ? 'subscribed' : 'none';
}

export function InstagramFacts({ contactId, refreshToken, className }: { contactId: string; refreshToken?: string | number; className?: string }) {
  const t = useTranslations('Contacts.instagramFacts');
  const ts = useTranslations('Contacts.channelStatus');
  const format = useFormatter();
  const [data, setData] = useState<FactsResponse | null>(null);
  const now = useNow({ updateInterval: 60_000 });

  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/contacts/${encodeURIComponent(contactId)}/identities`, { cache: 'no-store' })
      .then(async (res) => {
        const body = res.ok ? ((await res.json()) as FactsResponse) : null;
        if (!cancelled) setData(body);
      })
      .catch(() => {
        if (!cancelled) setData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [contactId, refreshToken]);

  if (!data?.enabled || !data.facts || data.identities.length === 0) return null;
  const facts = data.facts;
  const yesNo = (value: boolean | null) => (value === null ? t('unknown') : value ? t('yes') : t('no'));
  const when = (value: string | null) =>
    value ? format.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }) : t('unknown');
  const status = instagramStatus(data.identities.length > 0, facts.subscription);

  const subscribed = status === 'subscribed';
  // A yes/no fact as a small pill: tinted with a tick when true, quiet with a cross when false.
  const fact = (label: string, value: boolean | null) => (
    <li
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium',
        value ? 'bg-pink-500/10 text-pink-700 dark:text-pink-300' : 'bg-muted text-muted-foreground'
      )}
      title={`${label}: ${yesNo(value)}`}
    >
      {value ? <Check className="size-3" aria-hidden /> : <X className="size-3 opacity-60" aria-hidden />}
      {label}
      <span className="sr-only">: {yesNo(value)}</span>
    </li>
  );

  // One status row like Consent (brand tile, handle, subscription), then facts as pills and two quiet lines.
  return (
    <section className={cn('space-y-2.5', className)} aria-label={t('title')}>
      {data.identities.map((identity, index) => {
        const row = facts.identities.find((item) => item.id === identity.id);
        return (
          <div key={identity.id} className="space-y-2">
            <div className="flex min-w-0 items-center gap-3">
              <ChannelGlyph channel="instagram" className="size-8 rounded-lg" />
              <div className="min-w-0 flex-1">
                <h3 className="flex items-center gap-1 text-[13px] leading-5 font-semibold">
                  <span className="truncate">{identityLabel(identity, t('unknown'))}</span>
                  {row?.is_verified && <BadgeCheck className="size-3.5 shrink-0 text-sky-500" aria-label={t('verified')} />}
                </h3>
                <p className="text-muted-foreground truncate text-[12px] leading-4">
                  {row?.follower_count == null ? (
                    t('title')
                  ) : (
                    <>
                      <span className="text-foreground font-semibold tabular-nums">{format.number(row.follower_count, { notation: 'compact' })}</span>{' '}
                      {t('followers')}
                    </>
                  )}
                </p>
              </div>
              {index === 0 && (
                <span
                  className={cn(
                    'inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-medium',
                    subscribed
                      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : status === 'unsubscribed'
                        ? 'bg-red-500/10 text-red-700 dark:text-red-300'
                        : 'bg-muted text-muted-foreground'
                  )}
                  title={t('subscription')}
                >
                  {status === 'none' ? ts('none') : ts(status)}
                </span>
              )}
            </div>
            <ul className="flex flex-wrap gap-1.5 pl-11">
              {fact(t('followsYou'), row?.follows_business ?? null)}
              {fact(t('youFollow'), row?.business_follows ?? null)}
            </ul>
          </div>
        );
      })}
      <dl className="text-muted-foreground grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 pl-11 text-[12px] leading-4">
        <dt className="sr-only">{t('window')}</dt>
        <dd className="col-span-2 flex items-center gap-1.5">
          <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', facts.window_open_until ? 'bg-emerald-500' : 'bg-muted-foreground/50')} />
          {facts.window_open_until
            ? t('windowOpen', { time: format.dateTime(new Date(facts.window_open_until), { timeStyle: 'short', dateStyle: 'short' }) })
            : t('windowClosed')}
        </dd>
        <dt>{t('lastInteraction')}</dt>
        <dd className="text-foreground truncate" title={when(facts.last_interaction_at)}>
          {facts.last_interaction_at ? format.relativeTime(new Date(facts.last_interaction_at), now) : t('unknown')}
        </dd>
      </dl>
    </section>
  );
}
