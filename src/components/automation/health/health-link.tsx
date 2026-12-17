'use client';

/** The Health button in My Automations and Rules (v1.5-k); nothing while the automation health switch is off. */
import Link from 'next/link';
import { HeartPulse } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { cn } from '@/lib/utils';

export function HealthLink() {
  const t = useTranslations('AutomationHealth');
  const { data } = useWorkspaceChannels();
  if (!data?.automationHealth) return null;
  return (
    <Link href="/automation/health" aria-label={t('open')} data-testid="automation-health-link"
      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'shrink-0')}>
      <HeartPulse className="size-4" aria-hidden />
      <span className="hidden sm:inline">{t('open')}</span>
    </Link>
  );
}
