'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { SettingsSection, TileTone } from './settings-sections';

/**
 * A soft colour icon: the symbol in one of Apple's system colours on a light tint of that colour, so the sidebar keeps
 * its colours without shouting. `sm` sits in the sidebar, `md` beside a pane's title.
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
        'grid shrink-0 place-items-center',
        size === 'sm' ? 'size-5 rounded-[5px]' : 'size-8 rounded-[9px]',
        className,
      )}
      style={{ color: `var(--tile-${tone})`, backgroundColor: `color-mix(in srgb, var(--tile-${tone}) 14%, transparent)` }}
    >
      <Icon className={size === 'sm' ? 'size-3.5' : 'size-[18px]'} strokeWidth={2} />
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
