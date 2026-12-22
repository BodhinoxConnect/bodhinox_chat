'use client';

/** The words and number formats of the custom charts: names of figures, groupings and values, and card titles. */

import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { useBucketLabels, useDayLabel, useHourLabel } from '@/components/analytics/insights/format';
import { useDuration } from '@/components/analytics/shared';
import { isTimeGroup, type GroupId, type MeasureId, type SourceId } from '@/lib/analytics/explore/catalogue';
import { CALC_SIGNS } from '@/lib/analytics/explore/calc';
import type { DashboardCard } from '@/lib/analytics/explore/dashboard';
import type { VizKind, VizMisfit, VizUnit } from '@/lib/analytics/viz';
import { formatMoney } from '@/lib/format/money';
import { bucketOf, FIXED_VALUES, type VizWords } from './to-viz';

/** A stored word the list above does not know yet, made readable. */
const readable = (key: string) => key.charAt(0).toUpperCase() + key.slice(1).replace(/[_-]+/g, ' ');

export function useExploreWords(): VizWords & {
  group(id: GroupId): string; source(id: SourceId): string; kind(kind: VizKind): string;
  misfit(reason: VizMisfit): string; cardTitle(card: DashboardCard): string;
} {
  const t = useTranslations('Analytics.builder');
  const format = useFormatter();
  const locale = useLocale();
  const buckets = useBucketLabels();
  const hourLabel = useHourLabel();
  const dayLabel = useDayLabel();

  const value: VizWords['value'] = (group, { key, name }, range) => {
    const both = (label: string, long = label) => ({ label, long });
    if (isTimeGroup(group) && /^\d{4}-\d{2}-\d{2}(T\d{2})?$/.test(key)) {
      const bucket = bucketOf(group, key, range?.days);
      if (bucket !== 'month') return both(buckets.short(key, bucket), buckets.long(key, bucket));
      const date = new Date(`${key}T00:00:00Z`);
      return both(format.dateTime(date, { month: 'short', timeZone: 'UTC' }), format.dateTime(date, { month: 'long', year: 'numeric', timeZone: 'UTC' }));
    }
    if (group === 'hour' && /^\d{2}$/.test(key)) return both(hourLabel(Number(key)));
    if (group === 'weekday' && /^[1-7]$/.test(key)) return both(dayLabel(Number(key) - 1), dayLabel(Number(key) - 1, true));
    // Fixed words are translated. Everything else is a name people gave, or the stored text itself.
    const fixed = FIXED_VALUES[group];
    if (key === 'none' || fixed?.includes(key)) return both(t(`values.${group}.${key}`));
    return both(name ?? (fixed ? readable(key) : key));
  };

  const measure = (id: MeasureId) => t(`measures.${id}`);
  const groupName = (id: GroupId) => t(`groups.${id}`);
  // Lower case inside a title, but not for short forms such as "AI".
  const inside = (text: string) => (text.charAt(1) === text.charAt(1).toLocaleLowerCase(locale) ? text.charAt(0).toLocaleLowerCase(locale) + text.slice(1) : text);
  const calcName: VizWords['calc'] = ({ op, a, b }) => (op === 'percent' ? t('calcPercent', { a: measure(a), b: inside(measure(b)) }) : `${measure(a)} ${CALC_SIGNS[op]} ${inside(measure(b))}`);

  return {
    value,
    measure,
    calc: calcName,
    part: (group, key) => value(group, { key }, null).label,
    other: t('other'),
    group: groupName,
    source: (id) => t(`sources.${id}`),
    kind: (kind) => t(`kinds.${kind}`),
    misfit: (reason) => t(`misfit.${reason}`),
    cardTitle: (card) => {
      if (card.title) return card.title;
      if (card.note !== null) return card.note.trim().split('\n')[0].slice(0, 80);
      const names = [...(card.calc?.only ? [] : card.measures.map(measure)), ...(card.calc && !card.split ? [calcName(card.calc)] : [])];
      const figures = String(format.list(names.map((name, i) => (i ? inside(name) : name)), { type: 'conjunction' }));
      // One total has no grouping to name.
      if (card.kind === 'number' || card.kind === 'gauge') return figures;
      const split = card.split ? inside(groupName(card.split)) : '';
      if (card.group === 'time') return split ? t('title.overTimeSplit', { figures, split }) : t('title.overTime', { figures });
      const group = inside(groupName(card.group));
      return split ? t('title.bySplit', { figures, group, split }) : t('title.by', { figures, group });
    },
  };
}

/** A value as the cards write it. Money is in minor units; a dash where there is nothing to measure. */
export function useVizFormat(currency: string | null): (value: number | null, unit: VizUnit, compact?: boolean) => string {
  const format = useFormatter();
  const locale = useLocale();
  const duration = useDuration();
  return (value, unit, compact) => {
    if (value == null) return '–';
    switch (unit) {
      case 'money': return formatMoney(value, currency, { locale, compact });
      case 'duration': return value < 0 ? `-${duration(-value)}` : duration(value);
      case 'percent': return format.number(value / 100, { style: 'percent', maximumFractionDigits: 1 });
      case 'ratio': return `${format.number(value, { maximumFractionDigits: 2 })}×`;
      default: return format.number(value);
    }
  };
}
