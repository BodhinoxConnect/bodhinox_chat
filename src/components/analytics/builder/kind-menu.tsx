'use client';

/** The chart-type button of a dashboard card. Every type is listed; the ones that cannot show the card's figures say why. */

import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { misfit, VIZ_KINDS, type VizKind, type VizShape } from '@/lib/analytics/viz';
import { cn } from '@/lib/utils';
import { useExploreWords } from './words';

/** One line style for all: strokes on a 20 by 20 square. */
const DRAWN: Record<VizKind, string> = {
  number: 'M4 7.5 6.5 6v8M10 8.2a2.3 2.3 0 1 1 4 1.6L10 14h4.8',
  gauge: 'M3 14.5a7 7 0 0 1 14 0M10 14.5l3-5',
  line: 'M3 14l4-5 3.5 3L17 5',
  area: 'M3 11l4-4 3.5 2.5L17 4.5V16H3z',
  columns: 'M2.5 16.5h15M4 16.5v-6h3v6M8.5 16.5V4h3v12.5M13 16.5v-9h3v9',
  stacked: 'M4 16.5V7h4.5v9.5zM4 12h4.5M11.5 16.5v-13H16v13zM11.5 9H16',
  combo: 'M2.5 16.5h15M4 16.5v-5h3v5M8.5 16.5V9h3v7.5M13 16.5v-6h3v6M3 8l5-4 4 2 5-3.5',
  stackedBars: 'M3.5 2.5v15M3.5 4H16v3.5H3.5M10 4v3.5M3.5 11.5H13V15H3.5M8 11.5V15',
  waterfall: 'M2.5 16.5h15M3.5 16.5v-4h3v4M7.5 12.5V7h3v5.5M11.5 7V3.5h2.5V7zM15 3.5h2v13',
  ribbon: 'M3 4h3v4.5H3zM3 11h3v5H3zM14 4h3v5h-3zM14 11.5h3V16h-3zM6 4.5c4 0 4 7 8 7M6 11.5c4 0 4-7 8-7',
  bars: 'M3.5 2.5v15M3.5 4H16v3H3.5M3.5 8.5H12v3H3.5M3.5 13H8v3H3.5',
  pie: 'M10 3a7 7 0 1 0 7 7h-7zM13 3.7A7 7 0 0 1 16.3 7H13z',
  donut: 'M10 3a7 7 0 1 0 0 14a7 7 0 1 0 0-14zM10 7a3 3 0 1 0 0 6a3 3 0 1 0 0-6zM10 3v4M13 10h4',
  treemap: 'M3 4h14v12H3zM10.5 4v12M10.5 10.5H17',
  map: 'M3 5l4.5-2 5 2L17 3v12l-4.5 2-5-2L3 17zM7.5 3v12M12.5 5v12',
  funnel: 'M3 4h14l-4.5 6.5v5.5h-5v-5.5z',
  radar: 'M10 3l7 5-2.7 8.5H5.7L3 8zM10 7l3 2.4-1.2 3.8H8L6.8 9.4z',
  scatter: 'M3 3v14h14M6 12.5a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0M9.5 7.5a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0M13.5 11a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0',
  calendar: 'M3 4.5h14V17H3zM3 8.5h14M6.5 3v3M13.5 3v3M3 12.8h14M7.7 8.5V17M12.3 8.5V17',
  table: 'M3 4h14v12H3zM3 8h14M3 12h14M8 4v12',
};

export function KindIcon({ kind, className }: { kind: VizKind; className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('size-4 shrink-0', className)}>
      <path d={DRAWN[kind]} />
    </svg>
  );
}

/** `kind` is the type on screen. */
export function KindMenu({ kind, shape, title, onPick }: { kind: VizKind; shape: VizShape; /** The card's name, for screen readers. */ title: string; onPick: (kind: VizKind) => void }) {
  const t = useTranslations('Analytics.builder.kindMenu');
  const words = useExploreWords();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon-sm" aria-label={t('open', { title, kind: words.kind(kind) })} title={t('hint')} />}>
        <KindIcon kind={kind} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-1.5rem)]">
        <DropdownMenuRadioGroup value={kind} onValueChange={(next: VizKind) => onPick(next)}>
          {VIZ_KINDS.map((k) => {
            const why = misfit(k, shape);
            return (
              // The reason has to stay readable, so only the icon fades.
              <DropdownMenuRadioItem key={k} value={k} closeOnClick disabled={!!why} className="data-disabled:text-muted-foreground data-disabled:opacity-100">
                <KindIcon kind={k} className={why ? 'opacity-50' : undefined} />
                <span className="shrink-0">{words.kind(k)}</span>
                {why && <span className="ms-auto min-w-0 text-end text-xs">{words.misfit(why)}</span>}
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
