'use client';

// Shown in place of a page (or a settings tab) the workspace plan does not include, or as a notice
// above a page whose existing work stays usable (appointments). Nothing is deleted: what the
// workspace already has comes back as it was after an upgrade. The server still refuses the
// actions; this only explains why. It names the lowest plan that includes the feature (from the
// live plan rows) and sends members who cannot change the plan to their owner or admin.

import Link from 'next/link';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import { useLowestPlanWith } from '@/lib/billing/client';
import type { Feature } from '@/lib/billing/entitlements-catalogue';

export function FeatureLocked({ feature, notice = false }: { feature: Feature; notice?: boolean }) {
  const { accountRole } = useAuth();
  const planId = useLowestPlanWith(feature);
  // Only owners and admins change the plan (Billing.plans.adminsOnly).
  const canUpgrade = !!accountRole && hasMinRole(accountRole, 'admin');
  return <FeatureLockedView feature={feature} notice={notice} planId={planId} canUpgrade={canUpgrade} />;
}

/** The lock itself; `planId` is the lowest plan that includes the feature, null when unknown. */
export function FeatureLockedView({ feature, notice = false, planId, canUpgrade }: {
  feature: Feature; notice?: boolean; planId: string | null; canUpgrade: boolean;
}) {
  const t = useTranslations('Plan');
  const names = useTranslations('Settings.plan.features');
  const planNames = useTranslations('Billing.plans.names');

  const title = t('lockedTitle', { feature: names(feature) });
  const included = planId && planNames.has(planId) ? t('lockedIncludedIn', { plan: planNames(planId) }) : null;
  const body = [included, t(notice ? 'lockedNoticeBody' : 'lockedBody')].filter(Boolean).join(' ');
  const action = canUpgrade
    ? <Link href="/settings?tab=plan" className={buttonVariants({ size: 'sm', variant: notice ? 'outline' : 'default' })}>{t('lockedCta')}</Link>
    : <p data-store-hide="" className="text-sm text-muted-foreground">{t('lockedAskAdmin')}</p>;

  if (notice) {
    return (
      <div data-testid="feature-locked" data-feature={feature} role="status"
        className="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-card px-4 py-3">
        <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-foreground">{title}</p>
          <p className="text-sm text-muted-foreground">{body}</p>
        </div>
        {action}
      </div>
    );
  }
  return (
    <div data-testid="feature-locked" data-feature={feature} className="rounded-2xl border border-border bg-card">
      <EmptyState icon={Lock} title={title} body={body} action={action} />
    </div>
  );
}
