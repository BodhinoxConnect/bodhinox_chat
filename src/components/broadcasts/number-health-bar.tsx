'use client';

// One quiet line under the Campaigns title: the WhatsApp number's quality rating, daily
// messaging tier and an estimate of what is left today. Quality and tier
// come from Meta (/api/whatsapp/health); usage counts campaign sends only.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import type { PhoneHealth } from '@/lib/whatsapp/phone-health';

const QUALITY_DOT: Record<string, string> = {
  GREEN: 'bg-emerald-500',
  YELLOW: 'bg-amber-500',
  RED: 'bg-red-500',
  UNKNOWN: 'bg-muted-foreground/60',
};

export function NumberHealthBar() {
  const t = useTranslations('Broadcasts.health');
  const [health, setHealth] = useState<PhoneHealth | null>(null);
  const [used, setUsed] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    authFetch('/api/whatsapp/health').then((r) => (r.ok ? r.json() : null)).then((h) => live && setHealth(h)).catch(() => {});
    authFetch('/api/broadcasts/usage').then((r) => (r.ok ? r.json() : null)).then((u) => live && u && setUsed(u.campaignContacts24h)).catch(() => {});
    return () => { live = false; };
  }, []);

  if (!health || health.state === 'disconnected') return null;
  const limit = health.limit;
  const known = health.state !== 'unavailable';
  const remaining = limit?.kind === 'tier' && used !== null ? Math.max(0, limit.perDay - used) : null;

  return (
    <div data-support-area="campaigns.broadcasts.number-health" className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px]" data-testid="number-health">
      {/* Without an answer from Meta there is only that to say, not a row of "Unknown". */}
      {(known || health.quality !== 'UNKNOWN') && (
        <span className="flex items-center gap-1.5">
          <span aria-hidden className={`size-2 rounded-full ${QUALITY_DOT[health.quality] ?? QUALITY_DOT.UNKNOWN}`} />
          <span className="text-muted-foreground">{t('quality')}</span>
          <span className="font-medium text-foreground">{t(`ratings.${health.quality}`)}</span>
        </span>
      )}
      {(known || limit) && <span>
        <span className="text-muted-foreground">{t('tier')} </span>
        <span className="font-medium text-foreground">
          {limit?.kind === 'unlimited' ? t('unlimited') : limit ? t('perDay', { count: limit.perDay }) : t('unknown')}
        </span>
      </span>}
      {remaining !== null && (
        <span title={t('remainingHint')}>
          <span className="text-muted-foreground">{t('remaining')} </span>
          <span className="font-medium text-foreground">≈ {remaining.toLocaleString()}</span>
        </span>
      )}
      {health.state === 'unavailable' && (
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <span aria-hidden className="size-2 rounded-full bg-amber-500" />
          {t('unavailable')}
        </span>
      )}
    </div>
  );
}
