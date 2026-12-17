'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { campaignFunnel } from '@/components/broadcasts/broadcast-display';
import { revenueText } from '@/components/broadcasts/campaign-sales';
import { authFetch } from '@/lib/auth/client';
import type { AbResults, AbVersionResult } from '@/lib/broadcasts/ab-results';
import { AB_MIN_RECIPIENTS, campaignAbTestPublicEnabled } from '@/lib/broadcasts/ab-test-flag';

/**
 * Results per version of an A/B campaign (GET /api/broadcasts/[id]/ab-results), read again whenever `loaded` changes
 * (the page's campaign row). Null while the switch is off, before the page has loaded, and for a campaign without a test.
 */
export function useAbResults(broadcastId: string, loaded: unknown): AbResults | null {
  const [results, setResults] = useState<AbResults | null>(null);
  useEffect(() => {
    if (!loaded || !campaignAbTestPublicEnabled()) return;
    let live = true;
    authFetch(`/api/broadcasts/${encodeURIComponent(broadcastId)}/ab-results`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body: AbResults | null) => { if (live) setResults(body?.versions ? body : null); })
      .catch(() => {});
    return () => { live = false; };
  }, [broadcastId, loaded]);
  return results;
}

/** One column per version: the campaign's funnel, clicks and sales side by side. Numbers only, no winner. */
export function AbResultsCard({ results }: { results: AbResults | null }) {
  const t = useTranslations('Campaigns.abTest');
  const tStats = useTranslations('Broadcasts.detail.stats');
  if (!results) return null;
  const { versions, few } = results;
  const funnels = versions.map((v) => campaignFunnel({
    total_recipients: v.recipients, sent_count: v.sent, delivered_count: v.delivered, read_count: v.read,
    replied_count: v.replied, failed_count: v.failed,
  }));
  const share = (n: number, of: number) => (of > 0 ? Math.min(100, Math.round((n / of) * 100)) : 0);
  const row = (key: string, label: string, cell: (v: AbVersionResult, index: number) => React.ReactNode) => (
    <TableRow key={key} className="border-border/70">
      <TableHead scope="row" className="px-4 text-xs font-medium text-muted-foreground">{label}</TableHead>
      {versions.map((v, i) => <TableCell key={v.id} className="px-4 text-foreground tabular-nums">{cell(v, i)}</TableCell>)}
    </TableRow>
  );
  const counted = (value: number, percent: number) => (
    <>{value.toLocaleString()} <span className="text-xs text-muted-foreground">{percent}%</span></>
  );
  return (
    <section aria-label={t('results')} data-testid="ab-results" className="rounded-xl border border-border bg-card">
      <div className="space-y-1 border-b border-border px-4 py-3">
        <h2 className="text-sm font-medium text-foreground">{t('results')}</h2>
        {few && <p className="text-xs text-muted-foreground">{t('few', { count: AB_MIN_RECIPIENTS })}</p>}
      </div>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="border-border bg-muted hover:bg-muted">
              <TableHead className="h-9 px-4 text-xs font-semibold text-muted-foreground">{t('result')}</TableHead>
              {versions.map((v) => (
                <TableHead key={v.id} className="h-auto px-4 py-2 text-xs font-semibold text-foreground">
                  {t('versionLabel', { label: v.label })}
                  <span className="block font-normal text-muted-foreground">{v.template_name}</span>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {row('recipients', tStats('totalRecipients'), (v) => v.recipients.toLocaleString())}
            {(funnels[0] ?? []).map((step, s) => row(step.key, tStats(step.key), (_v, i) => counted(funnels[i][s].value, funnels[i][s].percent)))}
            {versions.some((v) => v.clicks !== null) &&
              row('clicks', t('clicks'), (v) => (v.clicks === null ? '-' : counted(v.clicks, share(v.clicks, v.sent))))}
            {row('orders', t('orders'), (v) => counted(v.orders, share(v.orders, v.sent)))}
            {row('sales', t('sales'), (v) => revenueText(v))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
