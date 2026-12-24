'use client';

/** The circle that marks a task done, like Reminders. */
import { Check } from 'lucide-react';

import { cn } from '@/lib/utils';

export function TaskCheck({ label, done = false, onClick }: { label: string; done?: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick}
      className={cn('relative grid size-[22px] shrink-0 place-items-center rounded-full border-[1.5px] transition-colors outline-none after:absolute after:-inset-2.5 focus-visible:ring-3 focus-visible:ring-ring/50',
        done ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/60 text-transparent hover:border-primary hover:text-primary')}>
      <Check className="size-3.5" strokeWidth={3} aria-hidden />
    </button>
  );
}
