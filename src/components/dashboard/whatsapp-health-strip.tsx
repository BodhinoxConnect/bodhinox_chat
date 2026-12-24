'use client';

// Home's channel status card: the WhatsApp number with its live status, quality
// rating and messaging limit, from GET /api/whatsapp/health (refreshed every
// five minutes while the tab is visible), then the Instagram connection.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';

import { Skeleton } from '@/components/dashboard/skeleton';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { buttonVariants } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { channelPath, channelSettingsPath } from '@/lib/channels/routes';
import type { ChannelConnection } from '@/lib/channels/workspace';
import type { PhoneHealth, QualityRating } from '@/lib/whatsapp/phone-health';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';

const QUALITY_TONE: Record<QualityRating, string> = {
  GREEN: 'bg-emerald-500',
  YELLOW: 'bg-amber-500',
  RED: 'bg-red-500',
  UNKNOWN: 'bg-muted-foreground/50',
};

/** Loads the workspace's WhatsApp health (nothing without an account); `failed` once a load did not succeed. */
export function useWhatsAppHealth(accountId: string | null | undefined) {
  const [health, setHealth] = useState<PhoneHealth | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    let running = false;
    async function load() {
      if (running || document.visibilityState === 'hidden') return;
      running = true;
      try {
        const response = await authFetch('/api/whatsapp/health', { signal: controller.signal });
        if (!response.ok) throw new Error('health');
        const next: PhoneHealth = await response.json();
        if (!controller.signal.aborted) {
          setHealth(next);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setHealth(null);
          setFailed(true);
        }
      } finally {
        running = false;
      }
    }
    void load();
    const interval = setInterval(() => void load(), 300_000);
    const visible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', visible);
    return () => {
      controller.abort();
      clearInterval(interval);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [accountId, retry]);
  return { health, failed, retry: () => setRetry((value) => value + 1) };
}

type Tone = 'good' | 'warn' | 'bad' | 'none';
const PILL: Record<Tone, string> = {
  good: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
  warn: 'bg-amber-500/15 text-amber-800 dark:text-amber-400',
  bad: 'bg-destructive/12 text-destructive',
  none: 'bg-muted text-muted-foreground',
};

/** One channel: its badge, name and detail, its status, then the way to its settings. */
function ChannelRow({ channel, title, href, detail, tone, status, meta, children }: {
  channel: Channel; title: string; href?: string; detail: string | null; tone: Tone; status: string; meta?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    // The hairline starts where the text does: padding, badge, gap. WhatsApp's row is first in its wrapper, so none above it.
    <div className="not-first:before:bg-separator relative flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 not-first:before:absolute not-first:before:start-16 not-first:before:end-0 not-first:before:top-0 not-first:before:h-px">
      <ChannelGlyph channel={channel} className="size-9 rounded-lg" />
      <div className="min-w-36 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {href
            ? <Link href={href} className="text-foreground focus-visible:ring-ring/50 relative rounded text-[15px] after:absolute after:-inset-x-1 after:-inset-y-3 after:content-[''] font-semibold tracking-tight outline-none hover:underline focus-visible:ring-2">{title}</Link>
            : <span className="text-foreground text-[15px] font-semibold tracking-tight">{title}</span>}
          <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-semibold', PILL[tone])}>
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
            {status}
          </span>
        </p>
        {detail && <p className="text-muted-foreground mt-0.5 text-[13px] tabular-nums">{detail}</p>}
        {meta}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

const DOT: Record<Tone, string> = { good: 'bg-emerald-500', warn: 'bg-amber-500', bad: 'bg-red-500', none: 'bg-muted-foreground/50' };

/** The line under Home's title: the WhatsApp Business API's status in words with its fix, and the plan. */
export function HomeStatusLine({ whatsapp, health, failed, onRetry, planName, canEdit }: {
  whatsapp: boolean; health: PhoneHealth | null; failed: boolean; onRetry: () => void; planName: string | null; canEdit: boolean;
}) {
  const t = useTranslations('Dashboard.operations.health');
  const state = health?.state ?? (failed ? 'unavailable' : 'loading');
  const tone: Tone = state === 'connected' ? 'good' : state === 'disconnected' ? 'bad' : state === 'unavailable' ? 'warn' : 'none';
  if (!whatsapp && !planName) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-6 gap-y-1 text-sm" data-support-area="home.status-line">
      {whatsapp && (
        <p className="flex min-h-9 flex-wrap items-center gap-x-2">
          <span className="text-muted-foreground">{t('apiStatus')}</span>
          <span role="status" className="text-foreground inline-flex items-center gap-1.5 font-semibold">
            <span aria-hidden className={cn('size-2 rounded-full', DOT[tone])} />
            {t(state === 'connected' ? 'live' : state === 'disconnected' ? 'notConnected' : state)}
          </span>
          {state === 'disconnected' && canEdit && <Link href={channelSettingsPath('whatsapp')} className={LINE_LINK}>{t('connect')}</Link>}
          {state === 'unavailable' && <button type="button" onClick={onRetry} className={LINE_LINK}>{t('retry')}</button>}
        </p>
      )}
      {planName && (
        <p className="flex min-h-9 flex-wrap items-center gap-x-2">
          <span className="text-muted-foreground">{t('currentPlan')}</span>
          <span className="text-foreground font-semibold">{planName}</span>
          {/* Owners and admins change the plan. */}
          {canEdit && <Link href="/settings?tab=plan" className={LINE_LINK}>{t('viewPlans')}</Link>}
        </p>
      )}
    </div>
  );
}

// 36px tall to the eye; the space around it brings the tap area to 44px.
const LINE_LINK = "relative after:absolute after:-inset-x-1 after:-inset-y-1 after:content-[''] text-primary focus-visible:ring-ring/50 inline-flex min-h-9 items-center rounded px-1 font-medium outline-none hover:underline focus-visible:ring-2";

const action = cn(buttonVariants({ variant: 'outline' }), 'min-h-11 max-lg:bg-secondary sm:min-h-9');

/** The WhatsApp number, from loaded health (null while loading). Without `canEdit` there is no way into the settings. */
export function WhatsAppHealthStripView({ health, failed, onRetry, canEdit = true }: {
  health: PhoneHealth | null;
  failed: boolean;
  onRetry?: () => void;
  canEdit?: boolean;
}) {
  const t = useTranslations('Dashboard.operations.health');
  const format = useFormatter();
  const state = health?.state ?? (failed ? 'unavailable' : 'loading');
  const quality = health?.quality ?? 'UNKNOWN';
  const limit = health?.limit?.kind === 'tier'
    ? t('perDay', { count: format.number(health.limit.perDay) })
    : t(health?.limit?.kind === 'unlimited' ? 'unlimited' : 'unknown');
  const tone = state === 'connected' ? 'good' : state === 'disconnected' ? 'bad' : state === 'unavailable' ? 'warn' : 'none';
  return (
    <div data-testid="whatsapp-health" data-support-area="home.whatsapp-health">
      <ChannelRow channel="whatsapp" title="WhatsApp" tone={tone} status={t(state)}
        detail={state === 'disconnected' ? t('connectHint') : (health?.displayPhoneNumber ?? null)}
        // Without an answer from WhatsApp there is no rating or limit to show, only the status.
        meta={state !== 'disconnected' && state !== 'unavailable' && (
          <dl className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
            <div className="flex flex-wrap items-center gap-x-1.5 whitespace-nowrap">
              <dt className="text-muted-foreground">{t('qualityLabel')}</dt>
              <dd data-quality={quality} className="text-foreground flex items-center gap-1.5 font-semibold">
                {state === 'loading' ? <Skeleton className="h-4 w-14" /> : (
                  <>
                    <span aria-hidden className={cn('size-2 rounded-full', QUALITY_TONE[quality])} />
                    {t(`ratings.${quality}`)}
                  </>
                )}
              </dd>
            </div>
            <div className="flex flex-wrap items-center gap-x-1.5 whitespace-nowrap">
              <dt className="text-muted-foreground">{t('limitLabel')}</dt>
              <dd className="text-foreground font-semibold tabular-nums">{state === 'loading' ? <Skeleton className="h-4 w-20" /> : limit}</dd>
            </div>
          </dl>
        )}>
        {state === 'unavailable' && onRetry && (
          <button type="button" onClick={onRetry} className={action}>{t('retry')}</button>
        )}
        {canEdit && (
          <Link href={channelSettingsPath('whatsapp')} className={action}>{t(state === 'disconnected' ? 'connect' : 'manage')}</Link>
        )}
      </ChannelRow>
    </div>
  );
}

/** The Instagram connection, from the workspace's channel state. */
export function InstagramStatusRow({ connection, canEdit }: { connection: ChannelConnection; canEdit: boolean }) {
  const t = useTranslations('Dashboard.operations.health');
  const [tone, status] = ({ live: ['good', 'connected'], attention: ['warn', 'attention'], none: ['none', 'notConnected'] } as const)[connection];
  return (
    <ChannelRow channel="instagram" title="Instagram" href={channelPath('instagram', 'home')} tone={tone} status={t(status)} detail={connection === 'none' ? t('instagramHint') : null}>
      {canEdit && (
        <Link href={channelSettingsPath('instagram')} className={action}>{t(connection === 'none' ? 'connect' : 'manage')}</Link>
      )}
    </ChannelRow>
  );
}
