'use client';

/**
 * The current section's pages as tabs (Campaigns: Broadcasts · Templates · Forms · Ads). On desktop
 * they sit in the middle of the toolbar, like a Mac segmented control, so the page starts with its
 * title; below lg the toolbar has no room and they sit above the page. Nothing for a section with
 * fewer than two tabs or for a page outside every section. Links, not buttons: every tab is its own URL.
 */

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { voiceCallsShown } from '@/components/calls/call-history/call-api';
import { cn } from '@/lib/utils';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { UpgradePill } from '@/components/ui/upgrade-badge';
import { planAllows, usePlan } from '@/lib/billing/client';
import { rulesTabHidden, useRulesIntoFlows } from '@/hooks/use-rules-into-flows';
import { AUTOMATION_RULES_PATH, activeTab, buildSections, featureForPath, sectionFor } from './sections';

export function SectionTabs({ placement }: { placement: 'toolbar' | 'page' }) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const { data: channels } = useWorkspaceChannels();
  const plan = usePlan();
  const rulesIntoFlows = useRulesIntoFlows();
  const found = sectionFor(pathname, buildSections(channels?.enabled, { webchat: channels?.webchat?.inUse === true, tasks: channels?.tasks === true, tickets: channels?.tickets === true, voice: voiceCallsShown(channels) }));
  // V1 P3 row 10b: with Rules moving into Flows, a workspace with no rules has no Rules tab.
  const section = found && rulesTabHidden(rulesIntoFlows)
    ? { ...found, tabs: found.tabs.filter((tab) => tab.href !== AUTOMATION_RULES_PATH) }
    : found;
  if (!section || section.tabs.length < 2) return null;
  const current = activeTab(pathname, section);
  const label = (tab: (typeof section.tabs)[number]) =>
    tab.channel ? `${t(tab.labelKey)} · ${t(`groups.${tab.channel}`)}` : t(tab.labelKey);
  return (
    <nav aria-label={t(section.labelKey)} data-testid="section-tabs" className={cn('studio-section-tabs overflow-x-auto [scrollbar-width:none]', placement === 'toolbar' ? 'hidden min-w-0 lg:block' : '-mx-1 mb-5 px-1 lg:hidden')}>
      <ul className="bg-muted inline-flex min-w-max gap-0.5 rounded-xl p-[3px]">
        {section.tabs.map((tab) => {
          const active = current?.href === tab.href;
          const feature = featureForPath(tab.href);
          return (
            <li key={tab.href}>
              <Link
                href={tab.href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex h-8 pointer-coarse:h-11 items-center rounded-[9px] px-3.5 text-[13px] font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-primary',
                  active
                    ? 'bg-card text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-[#3a3a3e]'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {label(tab)}
                {feature && !planAllows(plan, feature) && <span className="ms-1.5"><UpgradePill /></span>}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
