'use client';

// The chat side panel's "Website visit" (v1.2-w3): where a website chat's visitor came from, read from
// GET /api/webchat/conversations/<id>/visit. Only facts that are present are shown. The page is plain
// text unless it is an http(s) URL, then a link that opens in a new tab without referrer or opener.
// v1.2-w5: also what the visitor gave in the pre-chat form. A phone typed there is not verified; when it
// belongs to another contact, an admin may link the two (the existing, audited contact merge).
import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { authFetch } from '@/lib/auth/client';
import { countryName } from '@/lib/geo/country';
import { announceContactRecordsChanged } from '@/lib/inbox/panel-reload';
import { cn } from '@/lib/utils';
import { WEBCHAT_BROWSERS, WEBCHAT_DEVICES } from '@/lib/webchat/device';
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
  contact_id?: string;
  details?: {
    lead_at: string | null;
    consent_at: string | null;
    consent_version: string | null;
    whatsapp_opt_in_at: string | null;
    typed_phone: string | null;
    phone_match: { contact_id: string; name: string | null } | null;
  };
}

type LinkError = 'linkConflict' | 'linkBusy' | 'linkForbidden' | 'linkFailed';
const LINK_ERRORS: Record<string, LinkError> = {
  identity_conflict: 'linkConflict', phone_conflict: 'linkConflict', contact_busy: 'linkBusy', forbidden: 'linkForbidden',
};

/** Merges the visitor's contact into the existing one; null when done, else the message key. */
export async function linkVisitor(send: (input: string, init?: RequestInit) => Promise<Response>, keepId: string, mergeId: string): Promise<LinkError | null> {
  try {
    const res = await send('/api/contacts/merge', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep_id: keepId, merge_id: mergeId }) });
    if (res.ok) return null;
    const body = (await res.json().catch(() => null)) as { code?: string } | null;
    return LINK_ERRORS[body?.code ?? ''] ?? (res.status === 403 ? 'linkForbidden' : 'linkFailed');
  } catch {
    return 'linkFailed';
  }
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
export function WebsiteVisitFacts({ visit, onLink, className }: {
  visit: WebsiteVisit;
  /** Admins only: offer to link the visitor to the contact that has the typed phone number. */
  onLink?: () => void;
  className?: string;
}) {
  const t = useTranslations('Inbox.visit');
  const words = useTranslations('Analytics.webchat');
  const locale = useLocale();
  const format = useFormatter();
  // Stored as fixed words (src/lib/webchat/device.ts); a word this version does not know is shown as it is.
  const device = WEBCHAT_DEVICES.find((x) => x === visit.device);
  const browser = WEBCHAT_BROWSERS.find((x) => x === visit.browser);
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
  add('device', t('device'), device ? words(`device.${device}`) : visit.device);
  add('browser', t('browser'), browser ? words(`browser.${browser}`) : visit.browser);
  add('country', t('country'), visit.country ? countryName(locale, visit.country) : null);
  add('firstSeen', t('firstSeen'), visit.first_seen_at
    ? format.dateTime(new Date(visit.first_seen_at), { dateStyle: 'medium', timeStyle: 'short' }) : null);
  add('visits', t('visits'), visit.visits > 0 ? format.number(visit.visits) : null);
  const when = (value: string) => format.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' });
  const details = visit.details;
  add('consent', t('consent'), details?.consent_at
    ? [when(details.consent_at), details.consent_version ? t('consentVersion', { version: details.consent_version }) : ''].filter(Boolean).join(' · ') : null);
  add('whatsappOffers', t('whatsappOffers'), details?.whatsapp_opt_in_at ? when(details.whatsapp_opt_in_at) : null);
  add('typedPhone', t('typedPhone'), details?.typed_phone ? t('notVerified', { phone: details.typed_phone }) : null);
  const match = details?.phone_match;

  const heading = (
    <>
      <ChannelGlyph channel="webchat" className="size-6 rounded-md" />
      <span className="min-w-0 flex-1">
        <h3 className="truncate text-[13px] leading-[18px] font-semibold">{t('title')}</h3>
        {visit.widget_name && <span className="text-muted-foreground block truncate text-[12px] leading-4">{visit.widget_name}</span>}
      </span>
    </>
  );
  const box = 'bg-card ring-border/80 overflow-hidden rounded-xl ring-1';
  const head = 'flex min-h-12 min-w-0 items-center gap-2 px-3 py-1.5';

  // A box like Automation's, folded to its heading; open from the start when there is a contact to link.
  return (
    <section className={cn('!py-2.5', className)} aria-label={t('title')} data-panel-section="website-visit">
      {rows.length === 0 && !match ? <div className={cn(box, head)}>{heading}</div> : (
        <details className={cn('group/visit', box)} open={!!match}>
          <summary className={cn(head, 'hover:bg-muted/60 focus-visible:ring-ring/50 cursor-pointer list-none transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-inset [&::-webkit-details-marker]:hidden')}>
            {heading}
            <ChevronDown aria-hidden className="text-muted-foreground size-4 shrink-0 transition-transform duration-150 group-open/visit:rotate-180 motion-reduce:transition-none" />
          </summary>
          {rows.length > 0 && (
            <dl className="text-muted-foreground text-[12px] leading-4">
              {rows.map((row) => (
                <div key={row.key} className="border-border/70 flex items-baseline justify-between gap-4 border-t px-3 py-2" data-visit-fact={row.key}>
                  <dt className="shrink-0">{row.label}</dt>
                  <dd className="text-foreground min-w-0 text-end">{row.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {match && (
            <div className="border-border/70 space-y-1.5 border-t px-3 py-2.5 text-[12px] leading-4" data-testid="visit-phone-match">
              <p>{match.name ? t('phoneMatch', { name: match.name }) : t('phoneMatchUnnamed')}</p>
              {onLink && <Button type="button" size="sm" variant="outline" onClick={onLink} data-testid="visit-link-contact">{t('link')}</Button>}
            </div>
          )}
        </details>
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
  const t = useTranslations('Inbox.visit');
  const [visit, setVisit] = useState<WebsiteVisit | null>(null);
  const [canLink, setCanLink] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/webchat/conversations/${encodeURIComponent(conversationId)}/visit`, { cache: 'no-store' })
      .then(async (res) => {
        const body = res.ok ? ((await res.json()) as { visit?: WebsiteVisit; can_link?: boolean }) : null;
        if (cancelled) return;
        setVisit(body?.visit ?? null);
        setCanLink(body?.can_link === true);
      })
      .catch(() => {
        if (!cancelled) setVisit(null);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, refreshToken]);

  if (!visit) return null;
  const match = visit.details?.phone_match;
  const link = async () => {
    if (!match || !visit.contact_id) return;
    const problem = await linkVisitor(authFetch, match.contact_id, visit.contact_id);
    if (problem) { toast.error(t(problem)); return; }
    toast.success(t('linked'));
    setConfirming(false);
    // The chat now belongs to the other contact: every panel of this page holds the old one.
    announceContactRecordsChanged(match.contact_id);
    window.location.reload();
  };
  return (
    <>
      <WebsiteVisitFacts visit={visit} className={className} onLink={canLink && match && visit.contact_id ? () => setConfirming(true) : undefined} />
      {match && (
        <ConfirmDialog open={confirming} onOpenChange={setConfirming} title={t('linkConfirmTitle')}
          body={t('linkConfirmBody')} confirmLabel={t('link')} destructive onConfirm={link} />
      )}
    </>
  );
}
