'use client';

import Link from 'next/link';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { cn } from '@/lib/utils';

/** One line in place of a part of an open page that belongs to a closed area. */
export function ClosedPart({ className }: { className?: string }) {
  const t = useTranslations('NoAccess');
  return <p data-testid="closed-part" className={cn('text-muted-foreground text-sm', className)}>{t('part')}</p>;
}

/** In place of a page whose area the member's custom role has no access to (v3.2-a). `heading`: h2 inside a page that has its own title. */
export function NoAccess({ heading = 'h1' }: { heading?: 'h1' | 'h2' }) {
  const t = useTranslations('NoAccess');
  return (
    <div role="status" data-testid="no-access" className="rounded-2xl border border-border bg-card">
      <EmptyState icon={Lock} title={t('message')} heading={heading}
        action={<Link href="/settings?tab=profile" className={buttonVariants({ variant: 'outline' })}>{t('profile')}</Link>} />
    </div>
  );
}
