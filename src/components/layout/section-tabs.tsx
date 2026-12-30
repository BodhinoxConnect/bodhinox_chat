'use client';

/**
 * The current section's pages as tabs (Campaigns: All campaigns · Templates · Forms). On desktop
 * they sit in the middle of the toolbar, like a Mac segmented control, so the page starts with its
 * title; below lg the toolbar has no room and they sit above the page. Nothing for a section with
 * fewer than two tabs or for a page outside every section. Links, not buttons: every tab is its own URL.
 */

import { SlidingPill } from '@/components/ui/sliding-pill';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEdgeFade } from '@/components/ui/use-edge-fade';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAreaAccess } from '@/hooks/use-area';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useInstagramPostsVisible } from '@/components/instagram/use-instagram-accounts';
import { UpgradePill } from '@/components/ui/upgrade-badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { planAllows, usePlan } from '@/lib/billing/client';
import { allViewInUse } from '@/lib/inbox/inbox-scope';
import { rulesTabHidden, useRulesIntoFlows } from '@/hooks/use-rules-into-flows';
import { AUTOMATION_RULES_PATH, activeTab, buildSections, featureForPath, openSections, sectionFor } from './sections';

/** Phones: the row scrolls sideways only as far as the current tab needs to be seen. */
function toView(item: HTMLLIElement | null) {
  const row = item?.closest('nav');
  if (!item || !row) return;
  const [a, b] = [item.getBoundingClientRect(), row.getBoundingClientRect()];
  if (a.right > b.right) row.scrollLeft += a.right - b.right + 4;
  else if (a.left < b.left) row.scrollLeft += a.left - b.left - 4;
}

export function SectionTabs({ placement }: { placement: 'toolbar' | 'page' }) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const { data: channels } = useWorkspaceChannels();
  const postsVisible = useInstagramPostsVisible();
  const plan = usePlan();
  const fadeRef = useEdgeFade<HTMLElement>();
  const rulesIntoFlows = useRulesIntoFlows();
  const { isOpen } = useAreaAccess();
  const found = sectionFor(pathname, openSections(buildSections(channels?.enabled, { allView: allViewInUse(channels), tasks: channels?.tasks === true, tickets: channels?.tickets === true, sales: channels?.salesReports === true, spend: channels?.spendReport === true, posts: postsVisible }), isOpen));
  // V1 P3 row 10b: with Rules moving into Flows, a workspace with no rules has no Rules tab.
  const section = found && rulesTabHidden(rulesIntoFlows)
    ? { ...found, tabs: found.tabs.filter((tab) => tab.href !== AUTOMATION_RULES_PATH) }
    : found;
  if (!section || section.tabs.length < 2) return null;
  // Contacts lists its views on the left from lg (contacts-shell.tsx), like the Inbox; below lg the tab row stays.
  if (section.railTabs && placement === 'toolbar') return null;
  const current = activeTab(pathname, section);
  const label = (tab: (typeof section.tabs)[number]) =>
    tab.channel ? `${t(tab.labelKey)} · ${t(`groups.${tab.channel}`)}` : t(tab.labelKey);
  const row = section.tabs.filter((tab) => !tab.more);
  const overflow = section.tabs.filter((tab) => tab.more);
  const moreActive = overflow.some((tab) => tab.href === current?.href);
  const pill = (active: boolean) => cn(
    'flex h-8 pointer-coarse:h-11 items-center rounded-[9px] px-3.5 text-[13px] font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
    active ? 'bg-card text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-[#3a3a3e]' : 'text-muted-foreground hover:text-foreground',
  );
  return (
    <nav ref={fadeRef} aria-label={t(section.labelKey)} data-testid="section-tabs" className={cn('studio-section-tabs edge-fade-x overflow-x-auto [scrollbar-width:none]', placement === 'toolbar' ? 'hidden min-w-0 lg:block' : section.framed ? 'mb-0 px-3 pt-3 lg:hidden' : '-mx-1 mb-5 px-1 lg:hidden')}>
      <ul className="bg-muted relative inline-flex min-w-max gap-0.5 rounded-xl p-[3px]">
        <SlidingPill as="li" />
        {row.map((tab) => {
          const active = current?.href === tab.href;
          const feature = featureForPath(tab.href);
          return (
            <li key={tab.href} ref={active ? toView : undefined}>
              <Link
                href={tab.href}
                aria-current={active ? 'page' : undefined}
                className={pill(active)}
              >
                {label(tab)}
                {feature && !planAllows(plan, feature) && <span className="ms-1.5"><UpgradePill /></span>}
              </Link>
            </li>
          );
        })}
        {overflow.length > 0 && (
          <li ref={moreActive ? toView : undefined}>
            <DropdownMenu>
              <DropdownMenuTrigger render={<button type="button" data-pill-on={moreActive} className={cn(pill(moreActive), 'gap-1')} />}>
                {t('more')}
                <ChevronDown className="size-3.5" aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="bg-popover border-border min-w-44">
                {overflow.map((tab) => {
                  const feature = featureForPath(tab.href);
                  return (
                  <DropdownMenuItem key={tab.href} render={<Link href={tab.href} aria-current={current?.href === tab.href ? 'page' : undefined} />}>
                    {label(tab)}
                    {feature && !planAllows(plan, feature) && <span className="ms-auto"><UpgradePill /></span>}
                  </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        )}
      </ul>
    </nav>
  );
}
