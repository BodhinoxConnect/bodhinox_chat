import type { LucideIcon } from 'lucide-react';
import { AiSparkles } from '@/components/ui/ai-sparkles';

import type { TileTone } from '@/components/settings/settings-sections';
import { cn } from '@/lib/utils';

/**
 * An icon the way iOS draws one: a white symbol on one of Apple's system colours, a little lighter at the top.
 * Leads a list row on the Khaga AI pages (the agents have their own look).
 */
export function AppIcon({ icon: Icon, tone, className }: { icon: LucideIcon; tone: TileTone; className?: string }) {
  // Khaga needs no tile.
  if (Icon === AiSparkles) return <AiSparkles className={cn('size-7', className)} />;
  return (
    <span
      aria-hidden
      data-slot="app-icon"
      className={cn(
        'grid size-7 shrink-0 place-items-center rounded-[8px] text-white',
        className,
      )}
      style={{ background: `linear-gradient(to bottom, color-mix(in srgb, var(--tile-${tone}) 82%, white), var(--tile-${tone}))` }}
    >
      <Icon className="size-4" strokeWidth={2} />
    </span>
  );
}
