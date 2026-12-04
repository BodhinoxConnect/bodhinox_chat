'use client';

// Shown in place of a page (or a settings tab) the workspace plan does not include. Nothing is
// deleted: what the workspace already has comes back as it was after an upgrade. The server
// still refuses the actions; this only explains why the page is empty.

import Link from 'next/link';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import type { Feature } from '@/lib/billing/entitlements-catalogue';

export function FeatureLocked({ feature }: { feature: Feature }) {
  const t = useTranslations('Plan');
  const names = useTranslations('Settings.plan.features');
  return (
    <div data-testid="feature-locked" data-feature={feature} className="rounded-2xl border border-border bg-card">
      <EmptyState
        icon={Lock}
        title={t('lockedTitle', { feature: names(feature) })}
        body={t('lockedBody')}
        action={<Link href="/settings?tab=plan" className={buttonVariants({ size: 'sm' })}>{t('lockedCta')}</Link>}
      />
    </div>
  );
}
