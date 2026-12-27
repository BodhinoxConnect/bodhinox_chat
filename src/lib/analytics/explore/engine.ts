// Answers the questions of a custom dashboard. A request names figures and
// groupings from the catalogue; parseQueries accepts nothing else. runExplore
// works out which source runs the cards need, runs each different one once, and
// builds every card's answer from the results: zero-filled and in order for
// time, largest first otherwise, with the period before and the outlook when
// asked. Each run has its own savepoint, so one that fails answers 'error'
// without failing the other cards.

import { areaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { hasMinRole } from '@/lib/auth/roles';
import { getEntitlements, type Entitlements } from '@/lib/billing/entitlements';
import type { Feature } from '@/lib/billing/entitlements-catalogue';
import type { TenantTransaction } from '@/lib/db/tenant';
import { previousRange } from '../http';
import { timeKeys, type Channel, type InsightFilters } from '../insights';
import { ANALYTICS_STATEMENT_TIMEOUT_MS, AnalyticsInputError } from '../queries';
import { addDays, bucketKeys, dayCount, localDay, localMidnight, type AnalyticsRange } from '../range';
import {
  CARD_ID, groupsFor, isGroup, isMeasure, MAX_CARDS, MAX_MEASURES, MAX_ROWS, MEASURES, SOURCES, splitsFor,
  type GroupId, type MeasureId, type SourceId,
} from './catalogue';
import { outlookOf } from './outlook';
import type { SourceQuery, SourceResult } from './source';
import { EXPLORE_SOURCES } from './sources';
import { dayKey, daysLeft, parseWhere, picksDates, picksDays } from './where';
import type { ExploreAnswer, ExploreColumn, ExploreFilter, ExploreQuery, ExploreRow, Outlook } from './types';

/** Six cards of three figures fit several times over, with room for filters. */
const MAX_JSON = 8192;

/** Days of history behind the usual range, and days estimated after the period. */
const HISTORY_DAYS = 56;
const AHEAD_DAYS = 7;
const OUTLOOK_DAYS = { min: 7, max: 92 };

/** The whole request shares one 30 second transaction (withTenant); runs stop before it would be closed under them. */
const BUDGET_MS = 26_000;

// ------------------------------------------------------------ the question

/** The questions in ?cards=, checked against the catalogue. The error never repeats what was sent. */
export function parseQueries(raw: string | null): ExploreQuery[] {
  if (!raw || raw.length > MAX_JSON) throw new AnalyticsInputError('Invalid cards');
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    throw new AnalyticsInputError('Invalid cards');
  }
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_CARDS) throw new AnalyticsInputError('Invalid cards');
  const queries = list.map(parseQuery);
  if (new Set(queries.map((q) => q.id)).size !== queries.length) throw new AnalyticsInputError('Invalid card id');
  return queries;
}

const isChannel = (value: unknown): value is Channel => value === 'whatsapp' || value === 'instagram';

function parseQuery(value: unknown): ExploreQuery {
  if (typeof value !== 'object' || value === null) throw new AnalyticsInputError('Invalid card');
  const { id, measures, group, split = null, channel = null, outlook = false, where = [] } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !CARD_ID.test(id)) throw new AnalyticsInputError('Invalid card id');
  if (!Array.isArray(measures) || measures.length < 1 || measures.length > MAX_MEASURES || !measures.every(isMeasure)
    || new Set(measures).size !== measures.length) throw new AnalyticsInputError('Invalid figures');
  if (!isGroup(group) || !groupsFor(measures).includes(group)) throw new AnalyticsInputError('Invalid grouping');
  if (split !== null && !(isGroup(split) && splitsFor(measures, group).includes(split))) throw new AnalyticsInputError('Invalid split');
  if (channel !== null && !isChannel(channel)) throw new AnalyticsInputError('Invalid channel');
  if (typeof outlook !== 'boolean') throw new AnalyticsInputError('Invalid outlook');
  if (outlook && (measures.length !== 1 || !MEASURES[measures[0]].additive || split !== null || (group !== 'time' && group !== 'day')))
    throw new AnalyticsInputError('Invalid outlook');
  const filters = parseWhere(where, measures, group);
  if (outlook && picksDays(filters)) throw new AnalyticsInputError('Invalid outlook');
  return { id, measures, group, split, channel, where: filters, outlook };
}

// ------------------------------------------------------------ groups and keys

type SourceGroup = SourceQuery['group'];

/** Ad figures come per day, so one day of them is one point, never a midnight peak. */
const groupOf = (group: GroupId, range: AnalyticsRange, measures: readonly MeasureId[]): SourceGroup =>
  group === 'time' ? (range.days === 1 ? (measures.some((m) => MEASURES[m].source === 'ads') ? 'day' : 'clock') : range.bucket) : group;

const HOURS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));

/** Every key of a time or slot group that the filters leave, in order; null for the groups that are ranked instead. */
function keysOf(group: SourceGroup, range: AnalyticsRange, measures: readonly MeasureId[], where: readonly ExploreFilter[] = []): string[] | null {
  const keys = everyKey(group, range, measures);
  if (!keys || !where.length) return keys;
  const own = where.find((f) => f.group === group)?.keys;
  const hours = group === 'clock' ? where.find((f) => f.group === 'hour')?.keys : undefined;
  const days = picksDays(where) ? new Set(daysLeft(range, where)) : null;
  const buckets = days && group !== 'hour' ? new Set([...days].map((day) => dayKey(group, day))) : null;
  return keys.filter((key) => (!own || own.includes(key)) && (!hours || hours.includes(key.slice(11))) && (!buckets || buckets.has(group === 'clock' ? key.slice(0, 10) : key)));
}

function everyKey(group: SourceGroup, range: AnalyticsRange, measures: readonly MeasureId[]): string[] | null {
  switch (group) {
    // Bookings are counted when they take place, also later today.
    case 'clock': return measures.some((m) => MEASURES[m].source === 'bookings') ? HOURS.map((h) => `${range.startDay}T${h}`) : timeKeys(range);
    case 'day':
    case 'week': return bucketKeys({ ...range, bucket: group });
    case 'month': {
      const keys: string[] = [];
      for (let month = `${range.startDay.slice(0, 7)}-01`; month <= range.endDay; month = `${addDays(month, 31).slice(0, 7)}-01`) keys.push(month);
      return keys;
    }
    case 'hour': return HOURS;
    case 'weekday': return ['1', '2', '3', '4', '5', '6', '7'];
    default: return null;
  }
}

/** Points in time line up with the period before by position ("day 3"); slots and other groups by key. */
const byPosition = (group: SourceGroup) => group === 'clock' || group === 'day' || group === 'week' || group === 'month';

/** How many days of the period are in each week or month of it. */
function daysPerKey(group: SourceGroup, range: AnalyticsRange, where: readonly ExploreFilter[]): number[] {
  const days = new Map<string, number>();
  for (const day of daysLeft(range, where)) {
    const key = dayKey(group, day);
    days.set(key, (days.get(key) ?? 0) + 1);
  }
  return [...days.values()];
}

const endsToday = (range: AnalyticsRange) => localDay(range.to, range.timezone) === range.endDay;

/** The complete days up to the end of the period, with the weeks before it. */
function historyRange(range: AnalyticsRange): AnalyticsRange {
  const startDay = addDays(range.startDay, -HISTORY_DAYS);
  const endDay = endsToday(range) ? addDays(range.endDay, -1) : range.endDay;
  return {
    ...range, preset: 'custom', bucket: 'day', startDay, endDay, days: dayCount(startDay, endDay),
    from: localMidnight(startDay, range.timezone), to: localMidnight(addDays(endDay, 1), range.timezone),
  };
}

// ------------------------------------------------------------ running

export interface ExploreContext extends RoleHolder {
  tx: TenantTransaction;
  accountId: string;
  range: AnalyticsRange;
  /** The page's WhatsApp number; each card brings its own channel. */
  filters: InsightFilters;
}

/** One run of a source, shared by every card that asks the same thing. */
interface Job {
  source: SourceId;
  group: SourceGroup;
  split: GroupId | null;
  range: AnalyticsRange;
  filters: InsightFilters;
  where: ExploreFilter[];
  measures: Set<MeasureId>;
  /** Null when the run failed. */
  result: SourceResult | null;
}

/** The runs behind one period of a card. */
interface Runs {
  jobs: Job[];
  /** The split's own totals: a chat with two labels counts once here, and groups past MAX_ROWS are in. */
  parts: Job | null;
}

interface Plan {
  query: ExploreQuery;
  status: ExploreAnswer['status'];
  group: SourceGroup;
  now?: Runs;
  before?: Runs;
  history?: Job;
}

const sourcesOf = (measures: readonly MeasureId[]) => [...new Set(measures.map((m) => MEASURES[m].source))];

export async function runExplore(ctx: ExploreContext, queries: ExploreQuery[], { compare = false } = {}): Promise<ExploreAnswer[]> {
  const { range } = ctx;
  const deadline = Date.now() + BUDGET_MS;
  const allowed = statusReader(ctx, deadline);
  const jobs = new Map<string, Job>();

  const ask = (source: SourceId, group: SourceGroup, split: GroupId | null, channel: Channel | null, period: AnalyticsRange,
    measures: MeasureId[], where: ExploreFilter[]): Job => {
    const filters: InsightFilters = SOURCES[source].filtered
      ? { channel, whatsappConfigId: channel === 'instagram' ? null : ctx.filters.whatsappConfigId ?? null } : {};
    // The other figures of a run can change what it answers: a ranked group is cut by the first one, a split keeps the parts
    // of its own, ads pick their currency by them. Such runs are shared only for the very same figures. Beside money a count
    // covers one currency, alone it covers all of them, so those runs stay apart too.
    const lead = keysOf(group, period, measures) && !split && source !== 'ads' ? '' : measures.join();
    const id = [source, group, split, filters.channel, period.from.getTime(), period.to.getTime(), lead, measures.some(isMoney), JSON.stringify(where)].join('|');
    let job = jobs.get(id);
    if (!job) jobs.set(id, job = { source, group, split, range: period, filters, where, measures: new Set(), result: null });
    for (const measure of measures) job.measures.add(measure);
    return job;
  };
  const askPeriod = ({ query, group }: Plan, period: AnalyticsRange): Runs => ({
    jobs: sourcesOf(query.measures).map((source) =>
      ask(source, group, query.split, query.channel, period, query.measures.filter((m) => MEASURES[m].source === source), query.where)),
    parts: query.split && !keysOf(group, period, query.measures)
      ? ask(MEASURES[query.measures[0]].source, groupOf(query.split, period, query.measures), null, query.channel, period, query.measures, query.where) : null,
  });

  const plans: Plan[] = [];
  for (const query of queries) plans.push({ query, status: await allowed(query), group: groupOf(query.group, range, query.measures) });
  const open = plans.filter((plan) => plan.status === 'ok');
  // The figures themselves come first: when time runs out, only comparisons and outlooks are missing.
  for (const plan of open) plan.now = askPeriod(plan, range);
  if (compare) for (const plan of open) if (!picksDates(plan.query.where)) plan.before = askPeriod(plan, previousRange(range));
  for (const plan of open)
    if (plan.query.outlook && plan.group === 'day' && range.days >= OUTLOOK_DAYS.min && range.days <= OUTLOOK_DAYS.max)
      plan.history = ask(MEASURES[plan.query.measures[0]].source, 'day', null, plan.query.channel, historyRange(range), plan.query.measures, plan.query.where);

  for (const job of jobs.values())
    job.result = await attempt(ctx.tx, job.source, deadline, () => EXPLORE_SOURCES[job.source].run({
      tx: ctx.tx, accountId: ctx.accountId, role: ctx.role, range: job.range, filters: job.filters,
      group: job.group, split: job.split, measures: [...job.measures], where: job.where,
    }));

  return plans.map((plan) => answer(plan, range));
}

/** Whether this member may see a card's figures: the role (in the source's own area) first, then the plan, then whether the feature is on. */
function statusReader(ctx: ExploreContext, deadline: number): (query: ExploreQuery) => Promise<ExploreAnswer['status']> {
  let entitlements: Entitlements | undefined;
  const on = new Map<SourceId, boolean | null>();
  return async (query) => {
    const sources = sourcesOf(query.measures);
    const may = ({ area, minRole }: (typeof SOURCES)[SourceId]) => {
      const role = area ? areaRole(ctx, area) : ctx.role;
      return !!role && hasMinRole(role, minRole);
    };
    if (!sources.every((s) => may(SOURCES[s]))) return 'role';
    const features = sources.flatMap((s): Feature | Feature[] => SOURCES[s].feature ?? []);
    // Figures per member are part of the Team report.
    if (query.group === 'member' || query.where.some((f) => f.group === 'member')) features.push('advanced_reports');
    if (features.length) {
      const plan = entitlements ??= await getEntitlements(ctx.tx, ctx.accountId);
      if (!features.every((f) => plan.features[f])) return 'locked';
    }
    for (const source of sources) {
      const { available } = EXPLORE_SOURCES[source];
      if (!available) continue;
      if (!on.has(source)) on.set(source, await attempt(ctx.tx, source, deadline, async () => available({ tx: ctx.tx, accountId: ctx.accountId })));
      const state = on.get(source);
      if (!state) return state === null ? 'error' : 'off';
    }
    return 'ok';
  };
}

/**
 * Runs `work` in a savepoint; null when it failed, with the rest of the transaction still usable. A statement may take
 * half of the time that is left, so a source of two heavy statements still ends inside the transaction.
 */
async function attempt<T>(tx: TenantTransaction, source: SourceId, deadline: number, work: () => Promise<T>): Promise<T | null> {
  const left = deadline - Date.now();
  if (left < 1000) {
    console.error('[analytics-explore] no time left', { source });
    return null;
  }
  await tx.$executeRaw`SAVEPOINT explore_run`;
  try {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(Math.min(ANALYTICS_STATEMENT_TIMEOUT_MS, Math.floor(left / 2)))}, true)`;
    const result = await work();
    await tx.$executeRaw`RELEASE SAVEPOINT explore_run`;
    return result;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT explore_run`;
    console.error('[analytics-explore] a source failed', { source, code: errorCode(error) });
    return null;
  }
}

/** Only the SQLSTATE, the Prisma code or the error's class: the message can carry query values. */
function errorCode(error: unknown): string {
  const e = error as { name?: unknown; code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } } | null;
  const code = e?.meta?.driverAdapterError?.cause?.originalCode ?? e?.meta?.code ?? e?.code;
  if (typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code)) return code;
  return error instanceof Error ? error.name : 'unknown';
}

// ------------------------------------------------------------ the answer

const columnKey = (measure: MeasureId, part: string | null) => (part === null ? measure : `${measure}:${part}`);
const isMoney = (measure: MeasureId) => MEASURES[measure].unit === 'money';

/** The figures of one period of a card, looked up by group and column. */
interface Table {
  keys: string[];
  names: Map<string, string>;
  parts: string[];
  currency: string | null;
  otherCurrencies: boolean;
  /** Every group is known; false when the source cut the list. */
  complete: boolean;
  cell: (key: string, column: Pick<ExploreColumn, 'key' | 'measure'>) => number | null;
  total: (column: ExploreColumn) => number | null;
}

/** Null when one of the runs failed. `currency`: the only one money may be in; without one, that of the first source with money. */
function tableOf(query: ExploreQuery, { jobs, parts: partJob }: Runs, currency: string | null = null): Table | null {
  const results = new Map<SourceId, SourceResult>();
  for (const job of jobs) {
    if (!job.result) return null;
    results.set(job.source, job.result);
  }
  if (partJob && !partJob.result) return null;

  const paid = sourcesOf(query.measures.filter(isMoney)).map((source) => results.get(source)!);
  const only = currency ?? paid.find((r) => r.currency)?.currency ?? null;
  /** Money in another currency is left out, never added up or relabelled. */
  const foreign = (measure: MeasureId) => {
    const own = results.get(MEASURES[measure].source)?.currency;
    return isMoney(measure) && !!own && own !== only;
  };
  const read = (values: SourceResult['totals'] | undefined, measure: MeasureId): number | null => {
    if (foreign(measure)) return null;
    const value = values?.[measure];
    // Nobody bought is a count of zero; a median or a rate of nothing is unknown.
    return value !== undefined ? value : MEASURES[measure].additive || MEASURES[measure].unit === 'count' ? 0 : null;
  };

  const cells = new Map<string, Map<string, SourceResult['totals']>>();
  const names = new Map<string, string>();
  const parts = new Map<string, number>();
  for (const result of results.values())
    for (const row of result.rows) {
      const part = query.split ? row.part ?? 'none' : null;
      const group = cells.get(row.key) ?? new Map<string, SourceResult['totals']>();
      cells.set(row.key, group);
      if (row.name !== undefined) names.set(row.key, row.name);
      for (const measure of query.measures) if (row.values[measure] !== undefined) group.set(columnKey(measure, part), row.values);
      if (part !== null) parts.set(part, (parts.get(part) ?? 0) + (read(row.values, query.measures[0]) ?? 0));
    }
  // The database's own totals per part, where the rows do not add up to them.
  for (const row of partJob?.result?.rows ?? []) parts.set(row.key, read(row.values, query.measures[0]) ?? 0);

  return {
    keys: [...cells.keys()],
    names,
    parts: [...parts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([part]) => part),
    currency: only,
    otherCurrencies: paid.some((r) => r.otherCurrencies || (!!r.currency && r.currency !== only)),
    complete: cells.size <= MAX_ROWS,
    cell: (key, column) => read(cells.get(key)?.get(column.key), column.measure),
    total: ({ measure, part }) => (part === null ? read(results.get(MEASURES[measure].source)!.totals, measure)
      : foreign(measure) ? null : parts.get(part) ?? 0),
  };
}

function answer({ query, status, group, now, before, history }: Plan, range: AnalyticsRange): ExploreAnswer {
  const empty: ExploreAnswer = {
    id: query.id, status, columns: [], rows: [], totals: [], previous: null, previousTotals: null,
    currency: null, otherCurrencies: false, more: false, outlook: null,
  };
  if (!now) return empty;
  const table = tableOf(query, now);
  if (!table) return { ...empty, status: 'error' };

  const kept = query.where.find((f) => f.group === query.split)?.keys;
  const parts: (string | null)[] = query.split ? table.parts.filter((part) => !kept || kept.includes(part)) : [null];
  const columns: ExploreColumn[] = parts.flatMap((part) =>
    query.measures.map((measure) => ({ key: columnKey(measure, part), measure, part })));
  const fixed = keysOf(group, range, query.measures, query.where);
  // Split into parts, but nothing happened: no columns, so no empty rows either.
  let rows: ExploreRow[] = !columns.length ? [] : (fixed ?? table.keys).map((key) => {
    const name = table.names.get(key);
    return { key, ...(name !== undefined && { name }), values: columns.map((column) => table.cell(key, column)) };
  });
  if (!fixed) {
    // The first figure over all its parts; groups with nothing to rank by come last.
    const lead = (values: (number | null)[]) => (query.split ? values.reduce<number>((sum, v) => sum + (v ?? 0), 0) : values[0] ?? -Infinity);
    // A rate or a median of 0 is a figure; a count of 0 is nothing.
    // A chat with two labels is found by one and would list the other as well.
    const only = query.where.find((f) => f.group === query.group)?.keys;
    rows = rows.filter((row) => (!only || only.includes(row.key)) && row.values.some((v, i) => v !== null && (v !== 0 || !MEASURES[columns[i].measure].additive)))
      .sort((a, b) => { const x = lead(a.values), y = lead(b.values); return x === y ? 0 : y > x ? 1 : -1; })
      .slice(0, MAX_ROWS);
  }

  const past = before ? tableOf(query, before, table.currency) : null;
  const pastRange = before?.jobs[0].range;
  const pastKeys = byPosition(group) && pastRange ? keysOf(group, pastRange, query.measures, query.where) : null;
  // Weeks and months are cut by the ends of a period: three days of one are not compared with seven of another.
  const lengths = pastRange && (group === 'week' || group === 'month') ? [daysPerKey(group, range, query.where), daysPerKey(group, pastRange, query.where)] : null;
  const apart = (a: number, b: number) => Math.abs(a - b) > Math.max(a, b) / 10;
  const uneven = (i: number) => !!lengths && apart(lengths[0][i], lengths[1][i]);
  // Five Mondays against four: a count is not compared, a median or a rate is.
  const moreDays = !!pastRange && picksDays(query.where) && apart(daysLeft(range, query.where).length, daysLeft(pastRange, query.where).length);
  const unlike = (measure: MeasureId) => moreDays && (MEASURES[measure].additive || MEASURES[measure].unit === 'count');
  // A period without money still names the currency its neighbours are in.
  const currency = table.currency ?? past?.currency ?? history?.result?.currency ?? null;
  return {
    ...empty,
    columns,
    rows,
    totals: columns.map(table.total),
    previous: past && rows.map((row, i) => {
      const key = pastKeys ? pastKeys[i] : row.key;
      // No such point in a shorter period, or a group the cut list may have held: unknown, not zero.
      if (key === undefined || uneven(i) || (!fixed && !past.complete && !past.keys.includes(key))) return columns.map(() => null);
      return columns.map((column) => (!pastKeys && unlike(column.measure) ? null : past.cell(key, column)));
    }),
    previousTotals: past && columns.map((column) => (unlike(column.measure) ? null : past.total(column))),
    currency,
    otherCurrencies: table.otherCurrencies,
    more: !fixed && !table.complete,
    outlook: history ? outlook(query, history, currency, rows.map((row) => row.key), range) : null,
  };
}

function outlook(query: ExploreQuery, history: Job, currency: string | null, shown: string[], range: AnalyticsRange): Outlook | null {
  const table = tableOf(query, { jobs: [history], parts: null }, currency);
  if (!table) return null;
  const measure = query.measures[0];
  const days: { key: string; value: number }[] = [];
  for (const key of bucketKeys(history.range)) {
    const value = table.cell(key, { key: measure, measure });
    // Another currency than the chart's: no outlook rather than a wrong one.
    if (value === null) return null;
    days.push({ key, value });
  }
  return outlookOf(days, shown, endsToday(range) ? AHEAD_DAYS : 0);
}
