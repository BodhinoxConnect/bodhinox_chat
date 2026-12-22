/** Rules for a member's own dashboards: safe defaults, strict reading of saved ones, and the ready made ones. Pure. */

import { bestKind, misfit, VIZ_KINDS, type VizKind, type VizShape } from '@/lib/analytics/viz';
import { CALC_OPS, calcAdds, calcUnit, LINE_KINDS, type Calc } from './calc';
import { addsUp, CARD_ID, clash, groupsFor, isGroup, isMeasure, isTimeGroup, MAX_FILTER_KEYS, MAX_FILTERS, MAX_MEASURES, MEASURES, splitsFor, type GroupId, type MeasureId } from './catalogue';
import {
  CARD_HEIGHTS, CARD_LIMITS, CARD_WIDTHS, CELL_STYLES, MAX_DASHBOARDS, MAX_DASHBOARD_CARDS, MAX_NOTE, type CardFilter, type CardSize, type Dashboard, type DashboardCard,
} from './dashboard';
import { KEY_FORMS } from './keys';
import { gapFor, inside, tidy, type Place } from './layout';

export type TemplateKey = 'overview' | 'sales' | 'team' | 'campaigns' | 'ads' | 'blank';

const MAX_NAME = 60;
const MAX_TITLE = 80;
/** Fewer rows than this squeeze a chart that has axes or names. */
const CHART_ROOM = 28;

export function newCard(id: string, patch: Partial<DashboardCard> = {}): DashboardCard {
  return fitCard({
    title: '', kind: 'line', measures: ['chats.new'], group: 'time', split: null, values: false,
    legend: true, target: null, sort: 'value', limit: 8, compare: false, outlook: false, channel: null, color: null,
    calc: null, lines: [], share: false, cells: 'plain', where: [], note: null,
    x: 0, y: 0, w: CARD_WIDTHS.m, h: patch.kind === 'number' ? CARD_HEIGHTS.number : CARD_HEIGHTS.chart,
    ...patch, id,
  });
}

/** Before the answer is known, the rows and days are assumed to be enough, so no type is ruled out too early. */
export function shapeOf(card: DashboardCard, rows = 8): VizShape {
  const split = card.split !== null;
  const { calc } = card;
  const columns = calc?.only ? [] : card.measures.map((m) => ({ unit: MEASURES[m].unit, additive: addsUp(m, card.group) }));
  const unit = calc && calcUnit(calc);
  if (calc && unit) columns.push({ unit, additive: calcAdds(calc) && addsUp(calc.a, card.group) && addsUp(calc.b, card.group) });
  return {
    time: isTimeGroup(card.group),
    daily: card.group === 'time' || card.group === 'day',
    rows,
    // A split has one column per part; two stand for "several".
    columns: split ? [columns[0], columns[0]] : columns,
    split,
  };
}

/** Changes only the type, so switching back finds every other setting as it was. A number that becomes a chart gets the room for one. */
export function setKind(card: DashboardCard, kind: VizKind): DashboardCard {
  return { ...card, kind, h: card.kind === 'number' && kind !== 'number' ? Math.max(card.h, CHART_ROOM) : card.h };
}

export function fitCard(card: DashboardCard): DashboardCard {
  const known = [...new Set(card.measures.filter(isMeasure))].slice(0, MAX_MEASURES);
  const measures: MeasureId[] = known.length ? known : ['chats.new'];
  const groups = groupsFor(measures);
  // Every source knows 'time', which is first in the list.
  const group = groups.includes(card.group) ? card.group : groups[0];
  const split = card.split && splitsFor(measures, group).includes(card.split) ? card.split : null;
  const calc = card.calc && !split && measures.includes(card.calc.a) && measures.includes(card.calc.b) && calcUnit(card.calc) ? card.calc : null;
  const outlook = card.outlook && measures.length === 1 && MEASURES[measures[0]].additive && !split && (group === 'time' || group === 'day');
  const target = card.target !== null && Number.isFinite(card.target) && card.target >= 0 ? card.target : null;
  const next = { ...card, measures, group, split, outlook, target, calc };
  const shape = shapeOf(next);
  return misfit(next.kind, shape) ? { ...next, kind: bestKind(shape) } : next;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && CARD_ID.test(v);
const oneOf = <T>(list: readonly T[], v: unknown): v is T => (list as readonly unknown[]).includes(v);
const clamp = (v: string, max: number) => Array.from(v.trim()).slice(0, max).join('').trim();

function readCalc(v: unknown): Calc | null {
  if (!isObject(v)) return null;
  const { op, a, b, only } = v;
  return oneOf(CALC_OPS, op) && isMeasure(a) && isMeasure(b) ? { op, a, b, only: only === true } : null;
}

/** One filter per grouping, each with at least one value. A key the server would refuse is dropped: one would stop every chart it filters. */
export function readFilters(v: unknown): CardFilter[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  return v.flatMap((f): CardFilter[] => {
    if (!isObject(f) || !isGroup(f.group) || f.group === 'time' || seen.has(f.group) || [...seen].some((g) => clash(g as GroupId, f.group as GroupId)) || !Array.isArray(f.values)) return [];
    const form = KEY_FORMS[f.group];
    const keys = new Set<string>();
    const values = f.values.flatMap((x) => {
      if (!isObject(x) || typeof x.key !== 'string' || !form.test(x.key) || keys.has(x.key)) return [];
      keys.add(x.key);
      return [{ key: x.key, name: typeof x.name === 'string' && x.name.trim() ? x.name.slice(0, 200) : x.key }];
    }).slice(0, MAX_FILTER_KEYS);
    if (!values.length) return [];
    seen.add(f.group);
    return [{ group: f.group, values, ...(isId(f.from) && { from: f.from }) }];
  }).slice(0, MAX_FILTERS);
}

const readColor = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 8 ? v : null);

function readCard(v: unknown): DashboardCard | null {
  if (!isObject(v)) return null;
  const { id, title, kind, measures, group, split, x, y, w, h, values, legend, target, sort, limit, compare, outlook, channel, color } = v;
  if (
    !isId(id) || typeof title !== 'string' || !oneOf(VIZ_KINDS, kind) || ![x, y, w, h].every(Number.isFinite) || !oneOf(CARD_LIMITS, limit)
    || !Array.isArray(measures) || !measures.length || measures.length > MAX_MEASURES || !measures.every(isMeasure)
    || !isGroup(group) || !(split === null || isGroup(split))
    || typeof values !== 'boolean' || typeof legend !== 'boolean'
    || typeof compare !== 'boolean' || typeof outlook !== 'boolean'
    || !(target === null || (typeof target === 'number' && Number.isFinite(target) && target >= 0))
    || !(sort === 'value' || sort === 'name')
    || !(channel === null || channel === 'whatsapp' || channel === 'instagram')
    || !(color === null || (typeof color === 'number' && Number.isInteger(color) && color >= 1 && color <= 8))
  ) return null;
  // Only known fields are copied. A card that no longer fits the catalogue is healed, not lost.
  const box = inside({ x, y, w, h } as Place);
  return fitCard({ id, title: clamp(title, MAX_TITLE), kind, measures, group, split, ...box, values, legend, target, sort, limit, compare, outlook, channel, color,
    // Settings added later: a card saved before them reads as one that does not use them.
    calc: readCalc(v.calc), lines: LINE_KINDS.filter((k) => Array.isArray(v.lines) && v.lines.includes(k)), share: v.share === true,
    cells: oneOf(CELL_STYLES, v.cells) ? v.cells : 'plain', where: readFilters(v.where),
    note: typeof v.note === 'string' ? Array.from(v.note).slice(0, MAX_NOTE).join('') : null,
  });
}

/** The first of each id. */
function unique<T extends { id: string }>(items: (T | null)[], max: number): T[] {
  const seen = new Set<string>();
  return items.filter((item): item is T => !!item && !seen.has(item.id) && !!seen.add(item.id)).slice(0, max);
}

function readDashboard(v: unknown): Dashboard | null {
  if (!isObject(v)) return null;
  const { id, name, cards, updatedAt } = v;
  if (!isId(id) || typeof name !== 'string' || !Array.isArray(cards)) return null;
  const clean = clamp(name, MAX_NAME);
  if (!clean) return null;
  return {
    id,
    name: clean,
    cards: tidy(unique(cards.map(readCard), MAX_DASHBOARD_CARDS)),
    where: readFilters(v.where),
    color: readColor(v.color),
    locked: v.locked === true,
    updatedAt: typeof updatedAt === 'string' && !Number.isNaN(Date.parse(updatedAt)) ? updatedAt : new Date(0).toISOString(),
  };
}

export function readDashboards(raw: unknown): Dashboard[] {
  return Array.isArray(raw) ? unique(raw.map(readDashboard), MAX_DASHBOARDS) : [];
}

type Patch = Partial<DashboardCard>;
const figure = (measure: MeasureId, size: CardSize): Patch => ({ kind: 'number', measures: [measure], w: CARD_WIDTHS[size], compare: true });
const chart = (kind: VizKind, measures: MeasureId[], group: DashboardCard['group'], size: CardSize = 'l', patch: Patch = {}): Patch =>
  ({ kind, measures, group, w: CARD_WIDTHS[size], ...patch });
/** The cards of a ready dashboard, each in the next gap. */
const template = (key: TemplateKey, patches: Patch[]) => {
  const cards: DashboardCard[] = [];
  for (const patch of patches) {
    const card = newCard(`${key}-${cards.length + 1}`, patch);
    cards.push({ ...card, ...gapFor(cards, card) });
  }
  return { key, cards };
};

export const TEMPLATES: { key: TemplateKey; cards: DashboardCard[] }[] = [
  template('overview', [
    figure('chats.new', 's'), figure('chats.resolved', 's'), figure('chats.firstReply', 's'), figure('sales.revenue', 's'),
    chart('area', ['chats.new'], 'time', 'xl', { outlook: true }),
    chart('donut', ['chats.new'], 'channel'),
    chart('columns', ['chats.new'], 'weekday'),
  ]),
  template('sales', [
    figure('sales.revenue', 'm'), figure('sales.orders', 'm'), figure('sales.average', 'm'),
    chart('area', ['sales.revenue'], 'time', 'xl', { compare: true }),
    chart('donut', ['sales.revenue'], 'marketing'),
    chart('donut', ['sales.revenue'], 'buyer'),
    chart('bars', ['sales.revenue'], 'product'),
    chart('treemap', ['sales.revenue'], 'state', 'l', { values: true }),
    chart('columns', ['sales.orders'], 'hour', 'xl'),
  ]),
  template('team', [
    chart('bars', ['chats.resolved'], 'member'),
    chart('bars', ['chats.firstReply'], 'member'),
    chart('treemap', ['chats.messages'], 'member', 'l', { values: true }),
    chart('columns', ['chats.firstReply'], 'hour'),
  ]),
  template('campaigns', [
    figure('campaigns.sent', 'l'), figure('campaigns.readRate', 'l'),
    chart('line', ['campaigns.sent', 'campaigns.delivered', 'campaigns.read'], 'time', 'xl'),
    chart('bars', ['campaigns.read'], 'campaign'),
    chart('bars', ['campaigns.replied'], 'campaign'),
  ]),
  template('ads', [
    figure('ads.spend', 'm'), figure('ads.revenue', 'm'), figure('ads.return', 'm'),
    chart('line', ['ads.spend', 'ads.revenue'], 'time', 'xl'),
    chart('bars', ['ads.return'], 'adCampaign'),
    chart('funnel', ['ads.leads'], 'adCampaign'),
    chart('scatter', ['ads.spend', 'ads.revenue'], 'adCampaign', 'xl'),
  ]),
  template('blank', []),
];
