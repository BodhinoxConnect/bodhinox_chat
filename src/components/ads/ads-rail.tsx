'use client';

// The Ads page's views listed on the left from lg, in the same list as Contacts (contacts-shell.tsx) with the
// coloured icons of Settings: folded to icons or open, remembered in this browser. Below lg the page shows its
// tab row instead.

import { useState } from 'react';
import { ChartColumn, ChevronsLeft, ChevronsRight, ClipboardList, Inbox, Layers, ListTree, Megaphone, Send, Settings2, Zap, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { RAIL_ICON_ROW, RAIL_ROW, RAIL_SHEET, RAIL_TOGGLE } from '@/components/contacts/contacts-shell';
import type { TileTone } from '@/components/settings/settings-sections';
import { SettingsTile } from '@/components/settings/settings-tile';
import { RailTip } from '@/components/ui/rail-tip';
import { cn } from '@/lib/utils';

export type AdsTab = 'ads' | 'results' | 'leads' | 'forms' | 'audiences' | 'conversions' | 'setup' | 'campaigns' | 'rules';

const ITEMS: { tab: AdsTab; icon: LucideIcon; tone: TileTone }[] = [
  { tab: 'ads', icon: Megaphone, tone: 'blue' },
  { tab: 'results', icon: ChartColumn, tone: 'purple' },
  { tab: 'leads', icon: Inbox, tone: 'green' },
  { tab: 'forms', icon: ClipboardList, tone: 'indigo' },
  { tab: 'audiences', icon: Layers, tone: 'pink' },
  { tab: 'conversions', icon: Send, tone: 'teal' },
  { tab: 'setup', icon: Settings2, tone: 'gray' },
];
const MORE: typeof ITEMS = [
  { tab: 'campaigns', icon: ListTree, tone: 'brown' },
  { tab: 'rules', icon: Zap, tone: 'orange' },
];
const COLLAPSED_KEY = 'bodhinox.ads.rail-collapsed';

export function AdsRail({ value, onChange }: { value: AdsTab; onChange: (tab: AdsTab) => void }) {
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

  const row = ({ tab, icon, tone }: (typeof ITEMS)[number]) => {
    const active = tab === value;
    const label = t(`tabs.${tab}`);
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
              <SettingsTile icon={icon} tone={tone} />
            </button>
          </RailTip>
        ) : (
          <button {...button} className={cn(RAIL_ROW, active ? 'bg-foreground/[0.08] font-medium dark:bg-foreground/[0.12]' : 'hover:bg-foreground/[0.04] dark:hover:bg-foreground/[0.06]')}>
            <SettingsTile icon={icon} tone={tone} />
            <span className="truncate">{label}</span>
          </button>
        )}
      </li>
    );
  };

  return collapsed ? (
    <nav aria-label={t('tabsLabel')} data-testid="ads-rail" className={cn(RAIL_SHEET, 'w-11 items-center py-2')}>
      <ul className="flex w-full flex-col items-center gap-1">{ITEMS.map(row)}</ul>
      <ul className="border-separator mt-2 flex w-full flex-col items-center gap-1 border-t pt-2">{MORE.map(row)}</ul>
      <div className="min-h-0 flex-1" />
      <RailTip label={ts('expandSidebar')}>
        <button type="button" onClick={() => collapse(false)} aria-label={ts('expandSidebar')} className={RAIL_TOGGLE}>
          <ChevronsRight className="size-4 rtl:-scale-x-100" aria-hidden />
        </button>
      </RailTip>
    </nav>
  ) : (
    <nav aria-label={t('tabsLabel')} data-testid="ads-rail" className={cn(RAIL_SHEET, 'w-[200px]')}>
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <ul className="space-y-px">{ITEMS.map(row)}</ul>
        <p aria-hidden className="text-muted-foreground mt-4 px-2 pb-1 text-xs font-semibold">{ts('more')}</p>
        <ul className="space-y-px">{MORE.map(row)}</ul>
      </div>
      <div className="flex shrink-0 justify-end px-2 py-1.5">
        <button type="button" onClick={() => collapse(true)} aria-label={ts('collapseSidebar')} title={ts('collapseSidebar')} className={RAIL_TOGGLE}>
          <ChevronsLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        </button>
      </div>
    </nav>
  );
}
