'use client';

import type { ReactElement } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/**
 * The label beside an icon-only rail button (a folded sidebar or folder rail), shown at
 * once on hover or keyboard focus. Off when the label is already on screen.
 */
export function RailTip({ label, enabled = true, children }: { label: string; enabled?: boolean; children: ReactElement }) {
  if (!enabled) return children;
  return (
    <Tooltip>
      <TooltipTrigger delay={60} closeDelay={0} render={children} />
      <TooltipContent side="right" sideOffset={8}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
