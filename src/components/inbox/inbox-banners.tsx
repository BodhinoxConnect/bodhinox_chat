'use client';

import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * One inbox banner. `rank` orders them by urgency: 0 = blocked (a channel or
 * account that cannot send), 1 = needs attention, 2 = information.
 * `render` draws the full-width row; `trailing` (the "N more" control) goes
 * at the end of the most urgent row only.
 */
export interface InboxBannerRow {
  key: string;
  rank: 0 | 1 | 2;
  render: (trailing: ReactNode) => ReactNode;
}

/**
 * One banner at a time above the conversations: the most urgent shows, and
 * a quiet "N more" opens the rest underneath it (and closes them again).
 */
export function InboxBanners({ rows }: { rows: InboxBannerRow[] }) {
  const t = useTranslations('Inbox.page');
  const [expanded, setExpanded] = useState(false);
  const restId = useId();
  if (rows.length === 0) return null;
  // Array.prototype.sort is stable: equal ranks keep their given order.
  const [first, ...rest] = [...rows].sort((a, b) => a.rank - b.rank);
  const toggle =
    rest.length > 0 ? (
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={restId}
        onClick={() => setExpanded((open) => !open)}
        data-inbox-banner-toggle
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-amber-800 transition-colors duration-150 hover:bg-amber-500/15 focus-visible:outline-2 focus-visible:outline-amber-500 pointer-coarse:h-9 dark:text-amber-300"
      >
        {expanded ? t('fewerBanners') : t('moreBanners', { count: rest.length })}
        <ChevronDown
          className={cn('size-3.5 transition-transform duration-150', expanded && 'rotate-180')}
          aria-hidden
        />
      </button>
    ) : null;
  return (
    <div data-inbox-banners className="shrink-0">
      <div key={first.key}>{first.render(toggle)}</div>
      {rest.length > 0 && (
        <div id={restId} hidden={!expanded}>
          {expanded && rest.map((row) => <div key={row.key}>{row.render(null)}</div>)}
        </div>
      )}
    </div>
  );
}
