'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { SettingsSection, TileTone } from './settings-sections';

/**
 * A macOS System Settings icon: a white symbol on a rounded square in one of Apple's system colours.
 * `sm` sits in the sidebar, `md` beside a pane's title.
 */
export function SettingsTile({ icon: Icon, tone, size = 'sm', className }: {
  icon: LucideIcon;
  tone: TileTone;
  size?: 'sm' | 'md';
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'grid shrink-0 place-items-center text-white shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.08)]',
        size === 'sm' ? 'size-6 rounded-[7px]' : 'size-8 rounded-[9px]',
        className,
      )}
      style={{ backgroundColor: `var(--tile-${tone})` }}
    >
      <Icon className={size === 'sm' ? 'size-3.5' : 'size-[18px]'} strokeWidth={2.25} />
    </span>
  );
}

/** The section the settings page is showing, so a pane's head can show that section's tile. */
const SectionContext = createContext<SettingsSection | string | null>(null);

export function SettingsSectionProvider({ section, children }: { section: SettingsSection | string | null; children: ReactNode }) {
  return <SectionContext.Provider value={section}>{children}</SectionContext.Provider>;
}

export function useSettingsSection() {
  return useContext(SectionContext);
}
