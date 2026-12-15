import { isValidElement, type ReactNode } from 'react';

import { cn } from '@/lib/utils';
import { InfoHint } from '@/components/ui/info-hint';

/**
 * Section header shown at the top of every settings panel — a title,
 * its description behind an info button beside it (never a grey subtitle,
 * so every page starts the same way), and an optional right-aligned action
 * (e.g. "New template", "Invite member").
 */
export function SettingsPanelHead({
  title,
  icon,
  description,
  action,
  className,
}: {
  title: string;
  /** A logo before the title (a channel page shows its channel's mark, ManyChat's way). */
  icon?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const folded = textOf(description).trim() || null;
  return (
    <div
      className={cn(
        'mb-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between',
        className,
      )}
    >
      <div className="min-w-0 sm:flex-[1_1_16rem]">
        <div className="flex items-center gap-1">
          {icon ? <span className="mr-1.5 flex size-8 shrink-0 items-center justify-center">{icon}</span> : null}
          <h2 className="text-2xl font-bold tracking-tight text-foreground">
            {title}
          </h2>
          {folded ? <InfoHint text={folded} /> : null}
        </div>
      </div>
      {action ? <div className="max-w-full">{action}</div> : null}
    </div>
  );
}

/** The plain text inside a string or a small tree of elements (a rich description), for the info button. */
function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}
