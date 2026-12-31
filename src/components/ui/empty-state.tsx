import type { ComponentType, ReactNode } from 'react';

import { cn } from '@/lib/utils';

/** One icon, one line, one action. */
export function EmptyState({
  icon: Icon,
  title,
  heading: Title = 'p',
  body,
  action,
  className,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: string;
  /** Where the title is the heading of the page or section. */
  heading?: 'p' | 'h1' | 'h2';
  body?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-2 px-4 py-10 text-center', className)}>
      {Icon && (
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <Icon className="h-5 w-5" />
        </div>
      )}
      <Title className="text-sm font-semibold text-foreground">{title}</Title>
      {body && <p className="max-w-sm text-sm text-muted-foreground">{body}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
