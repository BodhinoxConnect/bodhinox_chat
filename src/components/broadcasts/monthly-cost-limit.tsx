'use client';

// The workspace's monthly campaign cost limit (ie-e), one row on the Campaigns page. Nothing while the server answers 404.
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { formatMinor } from '@/components/broadcasts/campaign-cost';
import { CostCapDialog } from '@/components/broadcasts/cost-cap-dialog';
import { Button } from '@/components/ui/button';
import { fetchWorkspaceCost, saveMonthlyCap } from '@/lib/broadcasts/campaign-client';
import { COST_CAP_CURRENCY, type WorkspaceCost } from '@/lib/broadcasts/cost-cap-flag';

export function MonthlyCostLimit({ isAdmin }: { isAdmin: boolean }) {
  const t = useTranslations('Campaigns.costCap');
  const [cost, setCost] = useState<WorkspaceCost | null>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    let live = true;
    void fetchWorkspaceCost().then((next) => { if (live) setCost(next); });
    return () => { live = false; };
  }, []);
  if (!cost) return null;
  return (
    <>
      <MonthlyCostRow cost={cost} isAdmin={isAdmin} onEdit={() => setEditing(true)} />
      {editing && (
        <CostCapDialog
          title={t('monthlyTitle')}
          description={t('monthlyHint')}
          currentMinor={cost.monthly_cap_minor}
          removeLabel={t('noLimit')}
          onSave={async (capMinor) => { setCost(await saveMonthlyCap(capMinor)); }}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}

export function MonthlyCostRow({ cost, isAdmin, onEdit }: { cost: WorkspaceCost; isAdmin: boolean; onEdit: () => void }) {
  const t = useTranslations('Campaigns.costCap');
  const locale = useLocale();
  const cap = cost.monthly_cap_minor;
  if (cap === null && !isAdmin) return null;
  // A limit already set can still be removed when the prices are gone.
  const unavailable = cap === null && !cost.rate_available.marketing;
  return (
    <div data-testid="monthly-cost-limit" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
      <span>
        {cap !== null
          ? t('monthlyRow', { spent: formatMinor(cost.month_spent_minor, COST_CAP_CURRENCY, locale), cap: formatMinor(cap, COST_CAP_CURRENCY, locale) })
          : unavailable ? t('cannotEstimate') : null}
        {cap !== null && cost.month_unpriced > 0 && ` ${t('unpriced', { count: cost.month_unpriced })}`}
      </span>
      {isAdmin && (
        <Button variant="outline" size="sm" disabled={unavailable} onClick={onEdit}>{cap === null ? t('setMonthly') : t('edit')}</Button>
      )}
    </div>
  );
}
