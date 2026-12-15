'use client';

// The chat side panel's "Website visit" (v1.2-w3): where a website chat's visitor came from, read from
// GET /api/webchat/conversations/<id>/visit. Only facts that are present are shown. The page is plain
// text unless it is an http(s) URL, then a link that opens in a new tab without referrer or opener.
import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { ChannelGlyph } from './channel-glyph';

export interface WebsiteVisit {
  widget_name: string | null;
  page_url: string | null;
  referrer_host: string | null;
  utm: { source: string | null; medium: string | null; campaign: string | null; term?: string | null; content?: string | null };
  device: string | null;
  browser: string | null;
  country: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  visits: number;
}

/** The page as a link target only when it is an http(s) URL; anything else stays text. */
export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** The facts as a view: presentational, so a test can render it without the network. */
export function WebsiteVisitFacts({ visit, className }: { visit: WebsiteVisit; className?: string }) {
  const t = useTranslations('Inbox.visit');
  const format = useFormatter();
  const href = safeHttpUrl(visit.page_url);
  const rows: { key: string; label: string; value: React.ReactNode }[] = [];
  const add = (key: string, label: string, value: React.ReactNode | null | undefined) => {
    if (value !== null && value !== undefined && value !== '') rows.push({ key, label, value });
  };
  add('page', t('page'), visit.page_url ? (href ? (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-foreground break-all underline-offset-2 hover:underline">
      {visit.page_url}
    </a>
  ) : <span className="break-all">{visit.page_url}</span>) : null);
  add('referrer', t('referrer'), visit.referrer_host);
  add('source', t('source'), visit.utm.source);
  add('medium', t('medium'), visit.utm.medium);
  add('campaign', t('campaign'), visit.utm.campaign);
  add('device', t('device'), visit.device);
  add('browser', t('browser'), visit.browser);
  add('country', t('country'), visit.country);
  add('firstSeen', t('firstSeen'), visit.first_seen_at
    ? format.dateTime(new Date(visit.first_seen_at), { dateStyle: 'medium', timeStyle: 'short' }) : null);
  add('visits', t('visits'), visit.visits > 0 ? format.number(visit.visits) : null);

  return (
    <section className={cn('space-y-2.5', className)} aria-label={t('title')} data-panel-section="website-visit">
      <div className="flex min-w-0 items-center gap-3">
        <ChannelGlyph channel="webchat" className="size-8 rounded-lg" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[13px] leading-5 font-semibold">{t('title')}</h3>
          {visit.widget_name && <p className="text-muted-foreground truncate text-[12px] leading-4">{visit.widget_name}</p>}
        </div>
      </div>
      {rows.length > 0 && (
        <dl className="text-muted-foreground grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 pl-11 text-[12px] leading-4">
          {rows.map((row) => (
            <div key={row.key} className="contents" data-visit-fact={row.key}>
              <dt>{row.label}</dt>
              <dd className="text-foreground min-w-0">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** Loads and shows the visit facts of one website chat; nothing while loading or on any error. */
export function WebsiteVisitSection({ conversationId, refreshToken, className }: {
  conversationId: string;
  refreshToken?: string | number;
  className?: string;
}) {
  const [visit, setVisit] = useState<WebsiteVisit | null>(null);

  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/webchat/conversations/${encodeURIComponent(conversationId)}/visit`, { cache: 'no-store' })
      .then(async (res) => {
        const body = res.ok ? ((await res.json()) as { visit?: WebsiteVisit }) : null;
        if (!cancelled) setVisit(body?.visit ?? null);
      })
      .catch(() => {
        if (!cancelled) setVisit(null);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, refreshToken]);

  return visit ? <WebsiteVisitFacts visit={visit} className={className} /> : null;
}
