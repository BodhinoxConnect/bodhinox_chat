'use client';

// An owner's workspaces as compact lines (Subscribers "By owner" and the owner page): name and link
// name, Main / Additional and Demo, plan and version, subscription state, lifecycle status,
// connected WhatsApp numbers and Instagram accounts, members. Each line opens the workspace page.

import Link from 'next/link';
import { Camera, ChevronRight, MessageCircle, Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { PlatformOwnerWorkspace } from '@/types/platform';
import { lifecycleTone, PlanBadge, StatusPill, subscriptionLabel, subscriptionStateTone, Tag } from './console-ui';
import { workspaceRank } from './console-model';

/** What the small icons on each workspace line count (shown once above an owner list). */
export function OwnerIconLegend() {
  const t = useTranslations('Platform.owners');
  const tt = useTranslations('Platform.tenants');
  const item = 'inline-flex items-center gap-1';
  return (
    <p className="text-footnote text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1" data-testid="owner-icon-legend">
      <span>{t('legend')}</span>
      <span className={item}><MessageCircle className="size-3.5" aria-hidden />{tt('whatsapp')}</span>
      <span className={item}><Camera className="size-3.5" aria-hidden />{tt('instagram')}</span>
      <span className={item}><Users className="size-3.5" aria-hidden />{t('membersLabel')}</span>
    </p>
  );
}

export function OwnerWorkspaces({ workspaces, id }: { workspaces: PlatformOwnerWorkspace[]; id?: string }) {
  const t = useTranslations('Platform.owners');
  const tp = useTranslations('Platform');
  const tt = useTranslations('Platform.tenants');
  return (
    <ul id={id} className="divide-border flex flex-col divide-y" data-testid="owner-workspaces">
      {workspaces.map((w) => {
        const shown = subscriptionLabel(w.subscriptionState, w.planId);
        return (
          <li key={w.accountId} data-testid="owner-workspace" className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
            <div className="flex min-w-0 flex-[1_1_14rem] flex-col gap-0.5">
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                <Link href={`/platform/tenants/${w.accountId}`} className="text-foreground truncate font-medium hover:underline">{w.name}</Link>
                <Tag tone={w.isMain ? 'primary' : 'neutral'}>{t(workspaceRank(w))}</Tag>
                {w.isDemo && <Tag>{t('demo')}</Tag>}
              </span>
              <span className="text-muted-foreground truncate text-xs">{w.slug ? `/w/${w.slug}` : tt('noLinkName')}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <PlanBadge id={w.planId} version={w.planVersion} />
              <StatusPill tone={subscriptionStateTone(w.subscriptionState)} title={shown === 'none' ? undefined : tp(`states.${w.subscriptionState}`)}>
                {tp(`statesShort.${shown}`)}
              </StatusPill>
              {w.lifecycleStatus !== 'active' && <StatusPill tone={lifecycleTone(w.lifecycleStatus)}>{tt(`lifecycle.${w.lifecycleStatus}`)}</StatusPill>}
            </div>
            <span className="text-muted-foreground inline-flex items-center gap-3 text-xs tabular-nums whitespace-nowrap">
              <span className="inline-flex items-center gap-1" title={tt('whatsapp')}>
                <MessageCircle className="size-3.5" aria-hidden /><span className="sr-only">{tt('whatsapp')}</span>{w.whatsappNumbers}
              </span>
              <span className="inline-flex items-center gap-1" title={tt('instagram')}>
                <Camera className="size-3.5" aria-hidden /><span className="sr-only">{tt('instagram')}</span>{w.instagramAccounts}
              </span>
              <span className="inline-flex items-center gap-1" title={t('membersLabel')}>
                <Users className="size-3.5" aria-hidden /><span className="sr-only">{t('membersLabel')}</span>{w.memberCount}
              </span>
            </span>
            <Link href={`/platform/tenants/${w.accountId}`} aria-label={t('openWorkspace', { name: w.name })}
              className="text-muted-foreground hover:text-foreground focus-visible:outline-ring inline-flex size-8 items-center justify-center rounded-md focus-visible:outline-2">
              <ChevronRight className="size-4" aria-hidden />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
