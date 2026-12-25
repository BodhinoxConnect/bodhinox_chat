'use client';

// The Ads page's views listed on the left from lg with plain
// icons, blue only for the open view, in three groups (the ads, the people, the rest): folded to icons or open, remembered in this browser. Below lg the page
// shows its tab row instead.

import { Fragment, useState } from 'react';
import { BarChart3, ChevronsLeft, ChevronsRight, ClipboardList, FolderKanban, Inbox, Layers, Megaphone, Send, Settings2, WandSparkles, Zap, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { RailTip } from '@/components/ui/rail-tip';
import { cn } from '@/lib/utils';

export const ADS_TABS = ['ads', 'agent', 'campaigns', 'results', 'leads', 'forms', 'audiences', 'rules', 'conversions', 'setup'] as const;
export type AdsTab = (typeof ADS_TABS)[number];

const GROUPS: { key: 'ads' | 'people' | 'tools'; tabs: AdsTab[] }[] = [
  { key: 'ads', tabs: ['ads', 'agent', 'campaigns', 'results'] },
  { key: 'people', tabs: ['leads', 'forms', 'audiences'] },
  { key: 'tools', tabs: ['rules', 'conversions', 'setup'] },
];
const ICONS: Record<AdsTab, LucideIcon> = {
  ads: Megaphone, agent: WandSparkles, campaigns: FolderKanban, results: BarChart3, leads: Inbox, forms: ClipboardList, audiences: Layers,
  rules: Zap, conversions: Send, setup: Settings2,
};
const RAIL_SHEET = 'border-separator hidden h-full shrink-0 flex-col border-e bg-[color-mix(in_srgb,var(--foreground)_3%,var(--card))] lg:flex';
const RAIL_TOGGLE = 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50';
const RAIL_ROW = 'flex h-8 w-full min-w-0 items-center gap-2 rounded-[8px] px-2 text-start text-[13px] text-foreground transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50';
const RAIL_ICON_ROW = 'text-primary inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50';
const COLLAPSED_KEY = 'bodhinox.ads.rail-collapsed';

export function AdsRail({ value, tabs, onChange }: {
  value: AdsTab;
  /** The views this member has. */
  tabs: readonly AdsTab[];
  onChange: (tab: AdsTab) => void;
}) {
  const t = useTranslations('Ads');
  const ts = useTranslations('Sidebar');
  // Shown only after the page has asked the server for its state, so storage can be read straight away.
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
  });
  const collapse = (next: boolean) => {
    setCollapsed(next);
    try { window.localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0'); } catch { /* not remembered */ }
  };

  const groups = GROUPS.map((g) => ({ ...g, tabs: g.tabs.filter((tab) => tabs.includes(tab)) })).filter((g) => g.tabs.length > 0);
  const row = (tab: AdsTab) => {
    const Icon = ICONS[tab];
    const active = tab === value;
    const label = t(`tabs.${tab}`);
    const picture = <Icon aria-hidden className={cn('size-4 shrink-0', active ? 'text-primary' : 'text-muted-foreground')} />;
    const button = {
      type: 'button' as const,
      onClick: () => onChange(tab),
      'aria-current': active ? ('page' as const) : undefined,
    };
    return (
      <li key={tab}>
        {collapsed ? (
          <RailTip label={label}>
            <button {...button} aria-label={label} className={cn(RAIL_ICON_ROW, active ? 'bg-foreground/[0.08] dark:bg-foreground/[0.12]' : 'hover:bg-foreground/[0.05]')}>
              {picture}
            </button>
          </RailTip>
        ) : (
          <button {...button} className={cn(RAIL_ROW, active ? 'bg-foreground/[0.08] font-medium dark:bg-foreground/[0.12]' : 'hover:bg-foreground/[0.04] dark:hover:bg-foreground/[0.06]')}>
            {picture}
            <span className="truncate">{label}</span>
          </button>
        )}
      </li>
    );
  };

  return collapsed ? (
    <nav aria-label={t('tabsLabel')} data-testid="ads-rail" className={cn(RAIL_SHEET, 'w-11 items-center py-2')}>
      <div className="slim-scroll flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto">
        {groups.map((g, i) => (
          <Fragment key={g.key}>
            {i > 0 && <span aria-hidden className="my-2 h-px w-5 shrink-0 bg-separator" />}
            <ul className="flex w-full flex-col items-center gap-1">{g.tabs.map(row)}</ul>
          </Fragment>
        ))}
      </div>
      <RailTip label={ts('expandSidebar')}>
        <button type="button" onClick={() => collapse(false)} aria-label={ts('expandSidebar')} className={RAIL_TOGGLE}>
          <ChevronsRight className="size-4 rtl:-scale-x-100" aria-hidden />
        </button>
      </RailTip>
    </nav>
  ) : (
    <nav aria-label={t('tabsLabel')} data-testid="ads-rail" className={cn(RAIL_SHEET, 'w-[200px]')}>
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {groups.map((g, i) => (
          <Fragment key={g.key}>
            {/* The first group is the page itself, so it needs no name. */}
            {i > 0 && <p id={`ads-rail-${g.key}`} className="mt-4 px-2 pb-1 text-xs font-semibold text-muted-foreground">{t(`tabGroups.${g.key}`)}</p>}
            <ul aria-labelledby={i > 0 ? `ads-rail-${g.key}` : undefined} className="space-y-px">{g.tabs.map(row)}</ul>
          </Fragment>
        ))}
      </div>
      <div className="flex shrink-0 justify-end px-2 py-1.5">
        <button type="button" onClick={() => collapse(true)} aria-label={ts('collapseSidebar')} title={ts('collapseSidebar')} className={RAIL_TOGGLE}>
          <ChevronsLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        </button>
      </div>
    </nav>
  );
}
