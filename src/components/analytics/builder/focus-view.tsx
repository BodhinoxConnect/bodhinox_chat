'use client';

/** One chart as large as the window allows, and its figures as a table. */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';

interface FocusViewProps {
  title: string;
  open: boolean;
  onClose: () => void;
  /** Draws the chart with a plot of this height in pixels. */
  chart: (height: number) => ReactNode;
  /** Left out for a chart that is a table already. */
  table?: ReactNode;
  notes?: ReactNode;
}

export function FocusView({ open, onClose, ...view }: FocusViewProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="flex h-[94dvh] max-w-[94vw] flex-col gap-0 overflow-hidden p-0 sm:max-w-[94vw]">
        <Inside {...view} />
      </DialogContent>
    </Dialog>
  );
}

/** Mounted with the window, so it opens on the chart every time. */
function Inside({ title, chart, table, notes }: Omit<FocusViewProps, 'open' | 'onClose'>) {
  const t = useTranslations('Analytics.builder.board.view');
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-separator py-2.5 ps-5 pe-14">
        <DialogTitle title={title} className="max-w-full min-w-0 truncate pe-0 text-[17px] font-semibold">{title}</DialogTitle>
        {table && (
          <SegmentedControl aria-label={t('label')} value={view} onValueChange={setView} size="sm"
            options={[{ value: 'chart', label: t('chart') }, { value: 'table', label: t('table') }]} />
        )}
      </header>
      {view === 'chart' || !table ? <Fill chart={chart} /> : <div className="slim-scroll min-h-0 flex-1 overflow-y-auto p-5">{table}</div>}
      {notes && <div className="shrink-0 space-y-0.5 px-5 pb-4 text-xs text-muted-foreground">{notes}</div>}
    </>
  );
}

const MIN_PLOT = 200;

/** Gives the plot what its names and keys leave free. Content that is still taller scrolls. */
function Fill({ chart }: { chart: FocusViewProps['chart'] }) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [plot, setPlot] = useState(() => Math.max(MIN_PLOT, Math.round(window.innerHeight * 0.7)));
  useEffect(() => {
    const [outside, content] = [box.current, inner.current];
    if (!outside || !content) return;
    const observer = new ResizeObserver(() => {
      const next = Math.max(MIN_PLOT, Math.floor(outside.clientHeight - Math.max(0, content.offsetHeight - plot)));
      if (Math.abs(next - plot) > 1) setPlot(next);
    });
    observer.observe(outside);
    observer.observe(content);
    return () => observer.disconnect();
  }, [plot]);
  return (
    <div ref={box} className="slim-scroll min-h-0 flex-1 overflow-y-auto">
      <div ref={inner} className="p-5">{chart(plot)}</div>
    </div>
  );
}
