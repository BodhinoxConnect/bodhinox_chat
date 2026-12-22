'use client';

import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';

import type { VizKind } from '@/lib/analytics/viz';
import { VizCombo, VizRibbon, VizStackedBars, VizWaterfall } from './flows';
import { VizFunnel, VizGauge, VizPie, VizRadar, VizTreemap } from './parts';
import { VizBars, VizCalendar, VizNumber, VizScatter, VizTable, VizTime } from './plots';
import type { VizProps } from './props';

/** The shapes of the states are only loaded by a page that has a map. */
const IndiaMap = dynamic(() => import('./map'));

/** Draws one dashboard chart as the chosen type. */
export function Viz({ kind, ...props }: VizProps & { kind: VizKind }) {
  const t = useTranslations('Analytics.viz');
  const { rows, totals } = props.data;
  const single = (kind === 'number' || kind === 'gauge') && totals.some((v) => v != null);
  if (!single && !rows.some((r) => r.values.some((v) => v != null)))
    return <p role="status" className="py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>;
  switch (kind) {
    case 'number': return <VizNumber {...props} />;
    case 'gauge': return <VizGauge {...props} />;
    case 'line':
    case 'area':
    case 'columns':
    case 'stacked': return <VizTime kind={kind} {...props} />;
    case 'combo': return <VizCombo {...props} />;
    case 'bars': return <VizBars {...props} />;
    case 'stackedBars': return <VizStackedBars {...props} />;
    case 'waterfall': return <VizWaterfall {...props} />;
    case 'ribbon': return <VizRibbon {...props} />;
    case 'pie': return <VizPie hole={false} {...props} />;
    case 'donut': return <VizPie hole {...props} />;
    case 'treemap': return <VizTreemap {...props} />;
    case 'map': return <IndiaMap {...props} />;
    case 'funnel': return <VizFunnel {...props} />;
    case 'radar': return <VizRadar {...props} />;
    case 'scatter': return <VizScatter {...props} />;
    case 'calendar': return <VizCalendar {...props} />;
    case 'table': return <VizTable {...props} />;
    default: {
      const never: never = kind;
      return never;
    }
  }
}
