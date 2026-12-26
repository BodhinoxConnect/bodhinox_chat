'use client';

import { useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { Loadable, PictureButton } from '@/components/analytics/insights/parts';
import { cn } from '@/lib/utils';

const SPANS = {
  4: 'min-[1000px]:col-span-4', 5: 'min-[1000px]:col-span-5', 6: 'min-[1000px]:col-span-6',
  7: 'min-[1000px]:col-span-7', 8: 'min-[1000px]:col-span-8', 12: '',
};

/** The 12-column page of an analytics screen. */
export function PageGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-12 gap-x-4 gap-y-7">{children}</div>;
}

/**
 * One titled part of an analytics screen: the title sits on the page, its content in one rounded group.
 * While new figures load the old ones stay, dimmed (`refreshing`). `table` holds the same figures as a
 * table, behind a button under the chart. `picture` (charts) offers "Download picture" while the server allows it. `span` is the width in twelfths from 1000px up.
 */
export function Block({ title, sub, tools, span = 12, loading = false, refreshing = false, error = false, onRetry, height, table, flush, picture, children, className }: {
  title: string;
  sub?: ReactNode;
  tools?: ReactNode;
  span?: keyof typeof SPANS;
  loading?: boolean;
  refreshing?: boolean;
  error?: boolean;
  onRetry?: () => void;
  /** Height class of the loading shape, so nothing jumps when the figures arrive. */
  height?: string;
  table?: ReactNode;
  /** No padding inside the group: for tables and rows that reach its edges. */
  flush?: boolean;
  picture?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const t = useTranslations('Analytics');
  const card = useRef<HTMLElement>(null);
  const [asTable, setAsTable] = useState(false);
  const ready = !loading && !error;
  return (
    <section ref={card} aria-label={title} className={cn('col-span-12 flex min-w-0 flex-col gap-2.5', SPANS[span], className)}>
      <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 px-1">
        <div className="min-w-0 flex-1 basis-48">
          <h2 className="text-title-3 text-balance">{title}</h2>
          {sub && <p className="mt-0.5 text-subhead text-muted-foreground">{sub}</p>}
        </div>
        {(tools || picture) && <div className="flex max-w-full flex-wrap items-center gap-2">{tools}{picture && <PictureButton title={title} card={card} />}</div>}
      </header>
      <div data-refreshing={refreshing || undefined} aria-busy={loading || refreshing || undefined}
        className={cn(GROUP_SURFACE, 'flex-1', flush ? 'overflow-hidden' : 'p-4 sm:p-5')}>
        {ready && !asTable ? children : ready ? table : (
          <Loadable loading={loading} error={error} onRetry={onRetry ?? (() => {})} height={height}>{null}</Loadable>
        )}
        {ready && table && (
          <button type="button" data-no-picture="" aria-expanded={asTable} onClick={() => setAsTable(!asTable)}
            className={cn('mt-3 -mb-1 rounded-md text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11', flush && 'mx-4 mb-3')}>
            {asTable ? t('kit.hideTable') : t('showTable')}
          </button>
        )}
      </div>
    </section>
  );
}
