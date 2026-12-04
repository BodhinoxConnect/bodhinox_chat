import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

const TONES = {
  blue: 'bg-sky-500/12 text-sky-600 dark:text-sky-400',
  violet: 'bg-violet-500/12 text-violet-600 dark:text-violet-400',
  amber: 'bg-amber-500/14 text-amber-600 dark:text-amber-400',
  green: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
  pink: 'bg-pink-500/12 text-pink-600 dark:text-pink-400',
  orange: 'bg-orange-500/12 text-orange-600 dark:text-orange-400',
  slate: 'bg-muted text-muted-foreground',
} as const;

export type PanelTone = keyof typeof TONES;

/** The small coloured icon tile that leads every contact-panel section heading. */
export function PanelIcon({ icon: Icon, tone, className }: { icon: LucideIcon; tone: PanelTone; className?: string }) {
  return (
    <span aria-hidden className={cn('flex size-6 shrink-0 items-center justify-center rounded-md', TONES[tone], className)}>
      <Icon className="size-3.5" />
    </span>
  );
}
