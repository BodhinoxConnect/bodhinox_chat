'use client';

// Leads tab of the Ads page (AD_LEAD_FOLLOWUP_ENABLED): how many leads each ad brought, with "View leads" (the table below,
// filtered to that ad) and, for admins, the ad's leads as CSV (the same export the table uses).
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Download, Loader2, Megaphone } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import type { LeadsByAdRow } from '@/lib/meta-ads/leads';
import { downloadLeadsCsv } from './leads-table';

export function LeadsByAdList({ ads, canManage, exporting, onViewLeads, onExport }: {
  ads: LeadsByAdRow[];
  canManage: boolean;
  /** The ad whose CSV is being made. */
  exporting: string | null;
  onViewLeads: (adId: string) => void;
  onExport: (adId: string) => void;
}) {
  const t = useTranslations('Ads.leads.byAd');
  const { formatWith } = useWorkspaceTime();
  if (ads.length === 0) {
    return (
      <div className="rounded-group border border-separator bg-grouped-surface">
        <EmptyState icon={Megaphone} title={t('empty')} />
      </div>
    );
  }
  return (
    <GroupedList>
      {ads.map((ad) => {
        const name = ad.adName || ad.adId;
        return (
          <GroupedListRow
            key={ad.adId}
            leading={<Megaphone className="size-4 text-primary" aria-hidden />}
            title={name}
            subtitle={[
              t('count', { count: ad.leads }),
              t('last', { when: formatWith(ad.lastLeadAt, { dateStyle: 'medium', timeStyle: 'short' }) }),
              ad.campaignName,
            ].filter(Boolean).join(' · ')}
            trailing={(
              <span className="flex gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => onViewLeads(ad.adId)} aria-label={t('viewLeadsNamed', { ad: name })}>
                  {t('viewLeads')}
                </Button>
                {canManage && (
                  <Button type="button" size="sm" variant="outline" disabled={exporting !== null} onClick={() => onExport(ad.adId)}
                    aria-label={t('exportNamed', { ad: name })}>
                    {exporting === ad.adId ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                    <span className="hidden sm:inline">{t('export')}</span>
                  </Button>
                )}
              </span>
            )}
          />
        );
      })}
    </GroupedList>
  );
}

export function LeadsByAd({ canManage, onViewLeads }: { canManage: boolean; onViewLeads: (adId: string) => void }) {
  const t = useTranslations('Ads');
  const [ads, setAds] = useState<LeadsByAdRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/meta-ads/leads/by-ad', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setAds(((await res.json()) as { ads: LeadsByAdRow[] }).ads);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const onExport = async (adId: string) => {
    setExporting(adId);
    const error = await downloadLeadsCsv(`?adId=${encodeURIComponent(adId)}`, t('loadFailed'));
    if (error) toast.error(error);
    setExporting(null);
  };

  return (
    <section data-support-area="ads.leads.by-ad" className="space-y-3" aria-labelledby="ads-leads-by-ad-title">
      <h2 id="ads-leads-by-ad-title" className="text-sm font-semibold text-foreground">{t('leads.byAd.title')}</h2>
      {failed ? <InlineError message={t('loadFailed')} onRetry={() => void load()} />
        : ads === null ? <PageLoading rows={3} />
          : <LeadsByAdList ads={ads} canManage={canManage} exporting={exporting} onViewLeads={onViewLeads} onExport={(id) => void onExport(id)} />}
    </section>
  );
}
