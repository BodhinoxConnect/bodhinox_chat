'use client';

/** The Health button in My Automations and Rules (v1.5-k); nothing while the automation health switch is off. */
import Link from 'next/link';
import { HeartPulse } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { cn } from '@/lib/utils';

export function HealthLink({ className }: { className?: string }) {
  const t = useTranslations('AutomationHealth');
  const { data } = useWorkspaceChannels();
  if (!data?.automationHealth) return null;
  return (
    <Link href="/automation/health" aria-label={t('open')} data-testid="automation-health-link"
      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'shrink-0', className)}>
      <HeartPulse className="size-4" aria-hidden />
      <span className="hidden sm:inline">{t('open')}</span>
    </Link>
  );
}

/** The same link inside the list's "..." menu on phones, where the toolbar has no room for one more button. */
export function HealthMenuItem({ className }: { className?: string }) {
  const t = useTranslations('AutomationHealth');
  const { data } = useWorkspaceChannels();
  if (!data?.automationHealth) return null;
  return (
    <DropdownMenuItem className={className} render={<Link href="/automation/health" />}>
      <HeartPulse className="h-3.5 w-3.5" aria-hidden />
      {t('open')}
    </DropdownMenuItem>
  );
}
