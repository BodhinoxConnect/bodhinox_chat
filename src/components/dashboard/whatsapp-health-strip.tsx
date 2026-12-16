'use client';

// The WhatsApp health strip: number status, quality rating and messaging limit
// in one compact line, from GET /api/whatsapp/health (refreshed every five
// minutes while the tab is visible). Home shows it; any page with a WhatsApp
// header (Broadcasts, Campaigns, Contacts) can drop it in as it is.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { RotateCw, Settings } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { channelSettingsPath } from '@/lib/channels/routes';
import type { PhoneHealth, QualityRating } from '@/lib/whatsapp/phone-health';
import { cn } from '@/lib/utils';

const QUALITY_TONE: Record<QualityRating, string> = {
  GREEN: 'bg-emerald-500',
  YELLOW: 'bg-amber-500',
  RED: 'bg-red-500',
  UNKNOWN: 'bg-muted-foreground/50',
};

/** Loads the workspace's WhatsApp health; `failed` once a load did not succeed. */
function useWhatsAppHealth(accountId: string | null | undefined) {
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

/** The strip itself, from loaded health (null while loading). */
export function WhatsAppHealthStripView({ health, failed, onRetry, className }: {
  health: PhoneHealth | null;
  failed: boolean;
  onRetry?: () => void;
  className?: string;
}) {
  const t = useTranslations('Dashboard.operations.health');
  const state = health?.state ?? (failed ? 'unavailable' : 'loading');
  const quality = health?.quality ?? 'UNKNOWN';
  const limit = health?.limit?.kind === 'tier'
    ? t('perDay', { count: health.limit.perDay })
    : t(health?.limit?.kind === 'unlimited' ? 'unlimited' : 'unknown');
  return (
    <div
      data-testid="whatsapp-health"
      data-support-area="home.whatsapp-health"
      className={cn('border-border bg-card text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border px-4 py-2 text-xs', className)}
    >
      <span className="text-foreground inline-flex items-center gap-2 font-semibold">
        <span
          aria-hidden
          className={cn(
            'size-2 rounded-full',
            state === 'connected' ? 'bg-emerald-500' : state === 'disconnected' || failed ? 'bg-red-500' : 'bg-muted-foreground/50',
          )}
        />
        WhatsApp
        <span className="text-muted-foreground font-normal">{t(state)}</span>
      </span>
      {health?.displayPhoneNumber && <span className="tabular-nums">{health.displayPhoneNumber}</span>}
      <span className="inline-flex items-center gap-1.5" data-quality={quality}>
        <span aria-hidden className={cn('size-1.5 rounded-full', QUALITY_TONE[quality])} />
        {t('quality', { value: t(`ratings.${quality}`) })}
      </span>
      <span>{t('limit', { value: limit })}</span>
      <span className="ml-auto inline-flex items-center gap-3">
        {(failed || state === 'unavailable') && onRetry && (
          <button type="button" onClick={onRetry} className="text-primary inline-flex items-center gap-1 font-medium hover:underline">
            <RotateCw className="size-3" aria-hidden />
            {t('retry')}
          </button>
        )}
        <Link
          href={channelSettingsPath('whatsapp')}
          aria-label={t('settings')}
          title={t('settings')}
          className="hover:text-foreground inline-flex size-6 items-center justify-center rounded-md transition-colors duration-150"
        >
          <Settings className="size-3.5" aria-hidden />
        </Link>
      </span>
    </div>
  );
}

function LiveStrip({ accountId, className }: { accountId: string; className?: string }) {
  const { health, failed, retry } = useWhatsAppHealth(accountId);
  return <WhatsAppHealthStripView health={health} failed={failed} onRetry={retry} className={className} />;
}

/** The live strip for the current workspace (a workspace switch starts it afresh). */
export function WhatsAppHealthStrip({ className }: { className?: string }) {
  const { accountId } = useAuth();
  if (!accountId) return null;
  return <LiveStrip key={accountId} accountId={accountId} className={className} />;
}
