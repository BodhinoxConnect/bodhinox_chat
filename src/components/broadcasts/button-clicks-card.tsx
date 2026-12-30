'use client';

// Clicks per button on the campaign page (backlog 313 b, GET /api/broadcasts/[id]/button-clicks). Nothing while the server answers
// 404 (CLICK_DETAILS_ENABLED off), without click tracking in the plan, and for a campaign without buttons.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { useCountryName } from '@/components/broadcasts/campaign-cost';
import { Bdi } from '@/components/ui/bdi';
import { authFetch } from '@/lib/auth/client';
import type { ButtonClicks } from '@/lib/broadcasts/button-clicks';
import type { PlaceLine } from '@/lib/broadcasts/click-places';

export function ButtonClicksCard({ broadcastId, status }: { broadcastId: string; /** Read again when it changes, not on every count while sending. */ status: string }) {
  const [clicks, setClicks] = useState<ButtonClicks | null>(null);
  useEffect(() => {
    let live = true;
    authFetch(`/api/broadcasts/${encodeURIComponent(broadcastId)}/button-clicks`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: ButtonClicks | null) => { if (live) setClicks(body); })
      .catch(() => {});
    return () => { live = false; };
  }, [broadcastId, status]);
  return clicks && <ButtonClicksView clicks={clicks} />;
}

/** The card itself, also for tests. */
export function ButtonClicksView({ clicks }: { clicks: ButtonClicks }) {
  const t = useTranslations('Campaigns.buttonClicks');
  const tAb = useTranslations('Campaigns.abTest');
  const tDevice = useTranslations('Analytics.webchat.device');
  const deviceTitle = useTranslations('Ads.breakdowns.splits')('device');
  const tSpend = useTranslations('Analytics.spend');
  const other = useTranslations('Analytics.builder')('other');
  const country = useCountryName();
  const versions = clicks.versions.filter((v) => v.link || v.answers.length);
  if (!versions.length) return null;

  const places = (title: string, lines: PlaceLine[], name: (key: string) => string) => lines.length > 0 && (
    <div className="min-w-0 flex-1 basis-48">
      <h3 className="text-xs text-muted-foreground">{title}</h3>
      <ul>
        {lines.map(({ key, people }) => (
          <li key={key ?? ''} className="flex items-baseline justify-between gap-4 py-1">
            <span className="min-w-0 [overflow-wrap:anywhere]">{key === null ? tSpend('notKnown') : key === 'other' ? other : name(key)}</span>
            <span className="tabular-nums">{people.toLocaleString()}</span>
          </li>
        ))}
      </ul>
    </div>
  );

  return (
    <section data-support-area="campaigns.broadcast-detail.clicks" aria-label={t('title')} data-testid="button-clicks"
      className="space-y-3 rounded-group border border-separator bg-grouped-surface p-4 text-sm text-foreground">
      <h2 className="font-medium">{t('title')}</h2>
      {versions.map(({ label, link, answers }) => (
        <div key={label ?? ''}>
          {label && <h3 className="text-xs text-muted-foreground">{tAb('versionLabel', { label })}</h3>}
          <ul className="divide-y divide-separator">
            {link && (
              <li className="flex flex-wrap items-baseline justify-between gap-x-4 py-1.5">
                <span className="min-w-0 [overflow-wrap:anywhere]">{link.name ? <Bdi>{link.name}</Bdi> : t('linkButton')}</span>
                <span className="tabular-nums text-muted-foreground">{t('opened', { people: link.people })} · {t('opens', { count: link.opens })}</span>
              </li>
            )}
            {answers.map(({ name, people }) => (
              <li key={name} className="flex flex-wrap items-baseline justify-between gap-x-4 py-1.5">
                <span className="min-w-0 [overflow-wrap:anywhere]"><Bdi>{name}</Bdi></span>
                <span className="tabular-nums text-muted-foreground">{t('tapped', { people })}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <p className="text-xs text-muted-foreground">{t('note')}</p>
      {(clicks.devices.length > 0 || clicks.countries.length > 0) && (
        <>
          <div className="flex flex-wrap gap-x-8 gap-y-3 border-t border-separator pt-3">
            {places(deviceTitle, clicks.devices, (key) => tDevice(key as 'mobile' | 'tablet' | 'desktop'))}
            {places(tSpend('country'), clicks.countries, country)}
          </div>
          <p className="text-xs text-muted-foreground">{t('placesNote')}</p>
        </>
      )}
    </section>
  );
}
