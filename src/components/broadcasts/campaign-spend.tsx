'use client';

// Estimated spend so far on the campaign page (ie-e), with the campaign's cost cap. Nothing while the server answers 404.
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { formatMinor } from '@/components/broadcasts/campaign-cost';
import { CostCapDialog } from '@/components/broadcasts/cost-cap-dialog';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { fetchCampaignCost, saveCampaignCap } from '@/lib/broadcasts/campaign-client';
import { COST_CAP_CURRENCY, type CampaignCostStatus } from '@/lib/broadcasts/cost-cap-flag';

export function CampaignSpendCard({ broadcastId, refreshKey, canSend, canCap = canSend, isAdmin }: {
  broadcastId: string;
  /** Changes when the campaign's status or sent count does: the figures are read again. */
  refreshKey: string;
  /** The member may send this campaign, and it can still send. */
  canSend: boolean;
  /** Its cap may be changed (never for an API campaign); as canSend when left out. */
  canCap?: boolean;
  isAdmin: boolean;
}) {
  const t = useTranslations('Campaigns.costCap');
  const confirm = useConfirm();
  const [cost, setCost] = useState<CampaignCostStatus | null>(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    let live = true;
    void fetchCampaignCost(broadcastId).then((next) => { if (live) setCost(next); });
    return () => { live = false; };
  }, [broadcastId, refreshKey]);

  if (!cost) return null;

  async function allowUnpriced() {
    if (!(await confirm({ title: t('unpricedConfirmTitle'), body: t('unpricedConfirmBody'), confirmLabel: t('sendUnpriced'), focusCancel: true }))) return;
    try {
      setCost(await saveCampaignCap(broadcastId, { allowUnpriced: true }));
      toast.success(t('unpricedAllowed'));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('saveFailed'));
    }
  }

  return (
    <>
      <CampaignSpendView cost={cost} onEdit={canSend && canCap ? () => setEditing(true) : undefined}
        onAllowUnpriced={canSend && isAdmin && cost.hit === 'unpriced' && !cost.unpriced_allowed ? allowUnpriced : undefined} />
      {editing && (
        <CostCapDialog
          title={t('changeCap')}
          description={t('changeCapHint')}
          currentMinor={cost.cap_minor}
          removeLabel={t('noCap')}
          onSave={async (capMinor) => { setCost(await saveCampaignCap(broadcastId, { capMinor })); }}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}

/** The card itself; buttons show only with their handler. */
export function CampaignSpendView({ cost, onEdit, onAllowUnpriced }: { cost: CampaignCostStatus; onEdit?: () => void; onAllowUnpriced?: () => void }) {
  const t = useTranslations('Campaigns.costCap');
  const locale = useLocale();
  return (
    <div data-support-area="campaigns.broadcast-detail.spend" data-testid="campaign-spend-card"
      className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border bg-card p-4">
      <div className="min-w-0 space-y-1">
        <h2 className="text-xs text-muted-foreground">{t('spentSoFar')}</h2>
        <p className="font-medium text-foreground">
          {cost.spent_minor === null ? t('cannotEstimate') : formatMinor(cost.spent_minor, COST_CAP_CURRENCY, locale)}
          {cost.cap_minor !== null && (
            <span className="font-normal text-muted-foreground"> {t('ofCap', { cap: formatMinor(cost.cap_minor, COST_CAP_CURRENCY, locale) })}</span>
          )}
        </p>
        {cost.unpriced > 0 && <p className="text-xs text-amber-600 dark:text-amber-400">{t('unpriced', { count: cost.unpriced })}</p>}
        <p className="text-xs text-muted-foreground">{t('note')}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {onAllowUnpriced && <Button variant="outline" size="sm" onClick={onAllowUnpriced}>{t('sendUnpriced')}</Button>}
        {onEdit && <Button variant="outline" size="sm" onClick={onEdit}>{cost.cap_minor === null ? t('setCap') : t('changeCap')}</Button>}
      </div>
    </div>
  );
}
