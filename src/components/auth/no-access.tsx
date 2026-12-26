'use client';

import Link from 'next/link';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';

/** In place of a page whose area the member's custom role has no access to (v3.2-a). */
export function NoAccess() {
  const t = useTranslations('NoAccess');
  return (
    <div role="status" data-testid="no-access" className="rounded-2xl border border-border bg-card">
      <EmptyState icon={Lock} title={t('message')}
        action={<Link href="/settings?tab=profile" className={buttonVariants({ variant: 'outline' })}>{t('profile')}</Link>} />
    </div>
  );
}
