'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { campaignFunnel } from '@/components/broadcasts/broadcast-display';
import { revenueText } from '@/components/broadcasts/campaign-sales';
import { authFetch } from '@/lib/auth/client';
import { NUMBER_NOT_ALLOWED } from '@/lib/auth/errors';
import type { AbResults, AbVersionResult } from '@/lib/broadcasts/ab-results';
import type { AbCounts, AbHoldout } from '@/lib/broadcasts/ab-winner';
import { AB_MIN_RECIPIENTS, campaignAbTestPublicEnabled } from '@/lib/broadcasts/ab-test-flag';
import { releaseAbWinner } from '@/lib/broadcasts/campaign-client';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { Broadcast } from '@/types';

/** The results as they travel: the hold-out (v1.4-m) only when the campaign has one, its time as text. */
export interface AbResultsView extends AbResults {
  holdout?: (Omit<AbHoldout, 'decide_at'> & { decide_at: string | null }) | null;
}

/**
 * Results per version of an A/B campaign (GET /api/broadcasts/[id]/ab-results), read again whenever `loaded` changes
 * (the page's campaign row). Null while the switch is off, before the page has loaded, and for a campaign without a test.
 */
export function useAbResults(broadcastId: string, loaded: unknown): AbResultsView | null {
  const [results, setResults] = useState<AbResultsView | null>(null);
  useEffect(() => {
    if (!loaded || !campaignAbTestPublicEnabled()) return;
    let live = true;
    authFetch(`/api/broadcasts/${encodeURIComponent(broadcastId)}/ab-results`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body: AbResultsView | null) => { if (live) setResults(body?.versions ? body : null); })
      .catch(() => {});
    return () => { live = false; };
  }, [broadcastId, loaded]);
  return results;
}

const OVERDUE_MS = 5 * 60_000;
const REFUSALS = new Set(['sample_sending', 'already_released', 'not_active', 'template_unavailable', 'offer_ended']);

interface HoldoutProps {
  campaign: Pick<Broadcast, 'id' | 'status'>;
  canSend: boolean;
  /** Reads the campaign again, and with it these results. */
  onChanged: () => void | Promise<void>;
}

/** What happens with the held back people: waiting, waiting for a person's choice, or sent the winner. */
function HoldoutSection({ holdout, campaign, canSend, onChanged }: HoldoutProps & { holdout: NonNullable<AbResultsView['holdout']> }) {
  const t = useTranslations('Campaigns.abTest.holdout');
  const tAb = useTranslations('Campaigns.abTest');
  const te = useTranslations('Campaigns.actions.errors');
  const confirm = useConfirm();
  const { formatDate } = useWorkspaceTime();
  const [busy, setBusy] = useState<'A' | 'B' | null>(null);
  const { state, held, result } = holdout;
  const running = campaign.status === 'sending' || campaign.status === 'paused';
  const choosing = running && (state === 'waiting' || state === 'needs_choice');
  const overdue = campaign.status === 'sending' && state === 'waiting' && !!holdout.decide_at && Date.parse(holdout.decide_at) + OVERDUE_MS < Date.now();

  async function choose(version: 'A' | 'B') {
    if (!(await confirm({
      title: t('confirmTitle', { version: tAb('versionLabel', { label: version }) }), body: t('confirmBody', { count: held }), confirmLabel: t(`send${version}`), focusCancel: true,
    }))) return;
    setBusy(version);
    try {
      const { released } = await releaseAbWinner(campaign.id, version);
      toast.success(t('sentToast', { count: released }));
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      toast.error(code === NUMBER_NOT_ALLOWED ? te(NUMBER_NOT_ALLOWED) : REFUSALS.has(code) ? t(`errors.${code}`) : t('errors.failed'));
    } finally {
      // After a refusal too: someone else, or the timer, may have chosen first.
      await onChanged();
      setBusy(null);
    }
  }

  const rate = (v: AbCounts) => `${v.delivered > 0 ? Math.min(100, Math.round((v.hits / v.delivered) * 1000) / 10) : 0}%`;
  const metric = t(`metrics.${holdout.metric}`);
  let text: string;
  if (state === 'released') text = t(holdout.decided_by !== 'auto' ? 'releasedManual' : result?.tie ? 'releasedTie' : 'releasedAuto', { version: tAb('versionLabel', { label: holdout.winner ?? 'A' }) });
  else if (campaign.status === 'scheduled') text = t('summary', { held: held.toLocaleString(), hours: holdout.wait_hours });
  else if (!running) text = t('stopped');
  else if (state === 'sampling') text = t('sampling', { count: held, hours: holdout.wait_hours });
  else if (state === 'needs_choice') text = t(`reasons.${holdout.choice_reason ?? 'small_sample'}`);
  else if (overdue) text = t('overdue');
  else text = t('waiting', { count: held, when: holdout.decide_at ? formatDate(holdout.decide_at) : '', metric });
  return (
    <div data-testid="ab-holdout" className="space-y-2 border-b border-border px-4 py-3 text-sm">
      <p className="text-foreground">{text}</p>
      {choosing && <p className="text-xs text-muted-foreground">{t('heldNow', { count: held })}</p>}
      {choosing && campaign.status === 'paused' && <p className="text-xs text-muted-foreground">{t('pausedNote')}</p>}
      {state === 'released' && result && (
        <p className="text-xs text-muted-foreground">
          {t('decidedOn', { metric, a: rate(result.a), b: rate(result.b) })}
        </p>
      )}
      {choosing && canSend && (
        <div className="flex flex-wrap items-center gap-2">
          {(['A', 'B'] as const).map((version) => (
            <Button key={version} size="sm" variant="outline" disabled={busy !== null} onClick={() => choose(version)}>
              {busy === version && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t(`send${version}`)}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/** One column per version: the campaign's funnel, clicks and sales side by side. A winner is named only for a hold-out. */
export function AbResultsCard({ results, ...actions }: { results: AbResultsView | null } & HoldoutProps) {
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
      {results.holdout && <HoldoutSection holdout={results.holdout} {...actions} />}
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
