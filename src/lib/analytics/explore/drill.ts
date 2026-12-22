/** Looking inside one mark of a chart: the filter a mark stands for, and the groupings it can be broken down by. Pure. */

import type { VizKind } from '@/lib/analytics/viz';
import { clash, filtersFor, groupsFor, isTimeGroup, MAX_FILTERS, type GroupId } from './catalogue';
import type { CardFilter, DashboardCard } from './dashboard';
import type { ExploreFilter } from './types';

/** One step down: the mark that was opened and what it was broken down by. */
export interface DrillStep {
  filter: CardFilter;
  to: GroupId;
}

/** The mark as a filter. A point in time is the hour, day, week or month it covers; null for what is not one group ("Other"). */
export function markFilter(group: GroupId, key: string, name: string, bucket: 'hour' | 'day' | 'week' | 'month'): CardFilter | null {
  if (key === 'other') return null;
  if (!isTimeGroup(group)) return { group, values: [{ key, name }] };
  return { group: bucket, values: [{ key: bucket === 'hour' ? key.slice(11) : key, name }] };
}

const LONGER: Partial<Record<GroupId, readonly GroupId[]>> = {
  month: ['time', 'month'],
  week: ['time', 'month', 'week'],
  day: ['time', 'month', 'week', 'day', 'weekday'],
  hour: ['time', 'month', 'week', 'day', 'weekday', 'hour'],
};

/** What is left to break a mark down by: shorter steps of time, and every other grouping its figures know. */
export function insideOf(card: Pick<DashboardCard, 'measures' | 'group' | 'where'>, mark: CardFilter): GroupId[] {
  const used = [...card.where, mark].map((f) => f.group);
  if (new Set(used).size > MAX_FILTERS) return [];
  const taken = new Set<GroupId>([card.group, ...used, ...used.flatMap((g) => LONGER[g] ?? [])]);
  // Without a time filter one "over time" says it all.
  if (!used.some((g) => LONGER[g])) for (const g of ['day', 'week', 'month'] as const) taken.add(g);
  return groupsFor(card.measures).filter((g) => !taken.has(g) && used.every((u) => filtersFor(card.measures, g).includes(u) && !used.some((v) => clash(u, v))));
}

const BROKEN_DOWN: readonly VizKind[] = ['number', 'gauge', 'calendar', 'waterfall', 'map'];

/** The card as it is drawn after the steps. Nothing of it is saved. */
export function drilled(card: DashboardCard, steps: readonly DrillStep[]): DashboardCard {
  const last = steps.at(-1);
  if (!last) return card;
  const where = [...card.where.filter((f) => !steps.some((s) => s.filter.group === f.group)), ...steps.map((s) => s.filter)];
  return { ...card, group: last.to, split: null, outlook: false, where, kind: BROKEN_DOWN.includes(card.kind) ? 'columns' : card.kind };
}

/** The steps, unless the card was changed under them (undo, another tab): the server refuses a question its figures cannot answer. */
export function stepsOf(card: DashboardCard, steps: readonly DrillStep[] = []): readonly DrillStep[] {
  const fits = steps.every(({ to }, i) => {
    const groups = drilled(card, steps.slice(0, i + 1)).where.map((f) => f.group);
    return groupsFor(card.measures).includes(to) && groups.every((g, at) => filtersFor(card.measures, to).includes(g) && !groups.slice(0, at).some((o) => clash(o, g)));
  });
  return fits ? steps : [];
}

export interface Applied {
  where: ExploreFilter[];
  /** Page filters this chart cannot take: its figures do not know the grouping, or it has as many as fit. */
  skipped: GroupId[];
  /** The mark of this chart that filters the others. The chart itself stays whole. */
  picked: CardFilter | null;
}

/** The filters a chart is asked with: its own, then those of the page. For the same grouping the chart's own one counts. */
export function appliedTo(card: Pick<DashboardCard, 'id' | 'measures' | 'group' | 'where'>, page: readonly CardFilter[]): Applied {
  const known = filtersFor(card.measures, card.group);
  const own = card.where.filter((f) => known.includes(f.group));
  // A chart that has been regrouped since no longer shows the mark, so it is filtered like any other.
  const picked = page.find((f) => f.from === card.id && (f.group === card.group || (card.group === 'time' && f.group in LONGER))) ?? null;
  const rest = page.filter((f) => f !== picked && !own.some((o) => o.group === f.group));
  const taken = own.slice(0, MAX_FILTERS);
  for (const f of rest) if (taken.length < MAX_FILTERS && known.includes(f.group) && !taken.some((o) => clash(o.group, f.group))) taken.push(f);
  return {
    where: taken.map((f) => ({ group: f.group, keys: f.values.map((v) => v.key) })),
    skipped: rest.filter((f) => !taken.includes(f)).map((f) => f.group),
    picked,
  };
}

