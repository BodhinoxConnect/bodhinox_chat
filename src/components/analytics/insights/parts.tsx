'use client';

import { useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronUp, ImageDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Skeleton } from '@/components/dashboard/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { useChartPictures } from './context';

/** "Download picture" on a chart card, while the server allows it (v3.0-e). */
export function PictureButton({ title, card }: { title: string; card: RefObject<HTMLElement | null> }) {
  const t = useTranslations('Analytics.insights.picture');
  const allowed = useChartPictures();
  const [busy, setBusy] = useState(false);
  const download = async () => {
    if (!card.current) return;
    setBusy(true);
    try {
      await (await import('./chart-picture')).downloadCardPicture(card.current, title);
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };
  if (!allowed) return null;
  return (
    <Button data-no-picture="" size="icon-sm" variant="outline" className="shrink-0 pointer-coarse:size-11" disabled={busy} aria-label={t('download')} title={t('download')}
      onClick={() => void download()}>
      <ImageDown aria-hidden />
    </Button>
  );
}

/** Loading and error states for a card body. */
export function Loadable({ loading, error, onRetry, height = 'h-48', children }: {
  loading: boolean; error: boolean; onRetry: () => void; height?: string; children: ReactNode;
}) {
  const t = useTranslations('Analytics');
  if (loading) return <Skeleton className={cn('w-full', height)} />;
  if (error)
    return <InlineError message={t('loadFailed')} onRetry={onRetry} />;
  return <>{children}</>;
}

export function Empty({ title, text, action }: { title: string; text?: string; action?: ReactNode }) {
  return <EmptyState title={title} body={text} action={action} className="py-8" />;
}

/** A two-option toggle in a card header (Counts / Rates, Runs / Click rate). */
export function MiniToggle<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: [T, string][]; onChange: (value: T) => void;
}) {
  return (
    <SegmentedControl size="sm" aria-label={label} value={value} onValueChange={onChange}
      options={options.map(([v, text]) => ({ value: v, label: text }))} />
  );
}

export interface Column<R> {
  key: string;
  label: string;
  numeric?: boolean;
  sort: (row: R) => number | string;
  cell: (row: R) => ReactNode;
}

/**
 * A table whose headers sort it (aria-sort), with an optional row limit and click-through rows. On a phone each
 * row is a small stack (the first column as its title) and a menu sorts them; the roles are written out because
 * `display: block` would otherwise drop the table meaning.
 */
export function SortableTable<R>({ caption, columns, rows, rowKey, initial, limit, onRow, rowLabel }: {
  caption: string;
  columns: Column<R>[];
  rows: R[];
  rowKey: (row: R) => string;
  initial: { key: string; dir: 1 | -1 };
  limit?: number;
  /** Clicking a row opens it (its first cell should hold a button for keyboard users). */
  onRow?: (row: R) => void;
  rowLabel?: (row: R) => string;
}) {
  const t = useTranslations('Analytics.kit.table');
  const [sort, setSort] = useState(initial);
  const column = columns.find((c) => c.key === sort.key) ?? columns[0];
  const sorted = [...rows].sort((a, b) => {
    const x = column.sort(a), y = column.sort(b);
    return (typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : Number(x) - Number(y)) * sort.dir;
  });
  const shown = limit ? sorted.slice(0, limit) : sorted;
  return (
    <>
      <div className="flex items-center gap-2 border-b border-separator px-4 py-2.5 text-[13px] text-muted-foreground sm:hidden">
        <span aria-hidden>{t('sortBy')}</span>
        <OptionSelect aria-label={t('sortBy')} value={sort.key} fit
          onValueChange={(key) => setSort({ key, dir: columns.find((c) => c.key === key)?.numeric ? -1 : 1 })}
          options={columns.map((c) => ({ value: c.key, label: c.label }))} />
      </div>
      <div className="relative overflow-x-auto">
        <table role="table" className="w-full text-sm max-sm:block">
          <caption className="sr-only">{caption}</caption>
          <thead role="rowgroup" className="max-sm:sr-only">
            <tr role="row" className="text-start text-xs text-muted-foreground">
              {columns.map((c) => {
                const on = sort.key === c.key;
                const Mark = on && sort.dir < 0 ? ChevronDown : ChevronUp;
                return (
                  <th key={c.key} role="columnheader" scope="col" aria-sort={on ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}
                    className={cn('px-4 py-2.5 font-medium whitespace-nowrap', c.numeric ? 'text-end' : 'text-start')}>
                    <button
                      type="button"
                      onClick={() => setSort((s) => ({ key: c.key, dir: s.key === c.key ? (s.dir === 1 ? -1 : 1) : c.numeric ? -1 : 1 }))}
                      className={cn('group/sort inline-flex min-h-6 items-center gap-1 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50', on && 'font-semibold text-foreground')}
                    >
                      {c.label}
                      <Mark aria-hidden className={cn('size-3', !on && 'opacity-0 group-hover/sort:opacity-50')} strokeWidth={2.5} />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody role="rowgroup" className="max-sm:block">
            {shown.map((row) => (
              <tr
                key={rowKey(row)}
                role="row"
                onClick={onRow ? () => onRow(row) : undefined}
                aria-label={rowLabel?.(row)}
                className={cn('border-t border-separator transition-colors duration-150 hover:bg-muted/50 max-sm:block max-sm:px-4 max-sm:py-3 max-sm:first:border-t-0', onRow && 'cursor-pointer')}
              >
                {columns.map((c, i) => (
                  <td key={c.key} role="cell" data-label={i ? c.label : undefined}
                    className={cn('px-4 py-2.5 max-sm:p-0', c.numeric && 'tabular-nums sm:text-end sm:whitespace-nowrap',
                      i === 0 ? 'max-sm:block max-sm:pb-1 max-sm:font-medium' : 'max-sm:flex max-sm:justify-between max-sm:gap-4 max-sm:py-0.5 max-sm:text-end max-sm:text-[13px] max-sm:before:shrink-0 max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]')}>
                    {c.cell(row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
