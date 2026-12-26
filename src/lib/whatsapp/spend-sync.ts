/**
 * Reading Meta's figures for the spend report (backlog 321, only while WHATSAPP_SPEND_REPORT_ENABLED is on), part of the daily
 * whatsapp.message_cost_sync job:
 *   syncRecentDays    the last 35 days by country, into whatsapp_message_costs (instead of the one long question of message-cost-sync.ts);
 *   syncSpendHistory  after the spend alert, a bounded number of further questions: days by number, into whatsapp_number_costs, and older
 *                     days by country and by number, until a year is read.
 *
 * Days are read in weeks, each asked for with a day more on both sides, and only the week's own days are kept: Meta cuts days at the
 * WhatsApp account's own midnight, so a day at the edge can come back cut, or in two answers. Every day therefore comes from one answer.
 *
 * What is stored for a day is replaced only by a whole answer that has this day. An answer that was cut off can add to it and raise it,
 * never lower it, and marks the day; an answer without the day, or without the figures at all, changes nothing.
 * whatsapp_cost_reads notes each day read, also one without messages, and whether its figures can be shown.
 *
 * Meta answers for the whole WhatsApp account. From the first day another workspace may have used the account (whatsapp_spend_scope) only
 * this workspace's own numbers count, by country as well. Days before that stay as they are when this workspace was there first. A day of
 * which it is not certain whose number it was is not shown: the reader says that there are no figures.
 *
 * A Meta error ends the reading of that account until tomorrow; a database error throws so the job retries. Tokens, Meta's answers and
 * numbers are never logged.
 */
import { Prisma } from '@prisma/client';

import { addDays } from '@/lib/analytics/range';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { WHATSAPP_GRAPH_BASE } from './graph-version';
import {
  costSyncNumbers, costSyncToken, insertMessageCosts, MESSAGE_COST_LOOKBACK_DAYS, MetaReadError, parsePoint, readPricingPages,
  type AnalyticsPage, type MessageCostRow,
} from './message-cost-sync';

const HOUR_MS = 3_600_000;
const SLICE_DAYS = 7;
/** Pages of answers one run may read after the spend alert, for all accounts of the workspace: the job shares its lane with campaigns. */
export const PAGES_PER_RUN = 12;
/** How often an older day is asked for when Meta's answer is never whole. */
export const MAX_TRIES = 5;
/** The oldest day asked for. With the extra day before it a question still begins less than a year ago, which is as far as Meta goes. */
export const HISTORY_DAYS = 363;

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const midnight = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** First and last day, both read. */
export interface DaySlice { from: string; to: string }

/** The days from..to in weeks, newest first. */
export function weeksOf(from: string, to: string): DaySlice[] {
  const out: DaySlice[] = [];
  for (let end = to; end >= from; end = addDays(end, -SLICE_DAYS)) {
    const start = addDays(end, 1 - SLICE_DAYS);
    out.push({ from: start < from ? from : start, to: end });
  }
  return out;
}

const daysOf = ({ from, to }: DaySlice): string[] => {
  const out: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) out.push(day);
  return out;
};

/** The question for one week, a day wider on both sides (never past now). */
export function spendUrl(wabaId: string, slice: DaySlice, dimensions: string, now: number, apiBase: string): string {
  const start = midnight(addDays(slice.from, -1)) / 1000;
  const end = Math.min(Math.floor(now / 1000), midnight(addDays(slice.to, 2)) / 1000);
  return `${apiBase}/${wabaId}?fields=currency,pricing_analytics.start(${start}).end(${end}).granularity(DAILY).dimensions(${dimensions})`;
}

interface SpendPoint { day: string; category: string; pricingType: string; country: string; phone: string; volume: number; cost: number | null }

/**
 * Meta's points of the week's own days. The day is the date 13 hours after the point's start, so a day that is not over yet (its point may
 * end now) keeps its date, in every zone from UTC-10 to UTC+13. `clean` is false when a point could not be read.
 */
export function spendPoints(pages: AnalyticsPage[], slice: DaySlice): { points: SpendPoint[]; clean: boolean } {
  const points: SpendPoint[] = [];
  let clean = true;
  for (const page of pages) for (const series of page.data ?? []) for (const raw of series.data_points ?? []) {
    const p = parsePoint(raw);
    if (!p) { clean = false; continue; }
    const day = utcDay(p.start * 1000 + 13 * HOUR_MS);
    if (day < slice.from || day > slice.to) continue;
    const phone = raw.phone_number ?? raw.phone;
    points.push({ day, category: p.category, pricingType: p.pricingType, country: p.country,
      phone: typeof phone === 'string' || typeof phone === 'number' ? String(phone).replace(/\D/g, '') : '', volume: p.volume, cost: p.cost });
  }
  return { points, clean };
}

/** Points with the same key added up. An amount Meta left out makes the sum "not known", never smaller. */
function sumBy<T extends object>(points: SpendPoint[], keyOf: (p: SpendPoint) => T | null): (T & { volume: number; cost: number | null })[] {
  const rows = new Map<string, T & { volume: number; cost: number | null }>();
  for (const p of points) {
    const key = keyOf(p);
    if (!key) continue;
    const id = JSON.stringify(key);
    const row = rows.get(id);
    if (!row) rows.set(id, { ...key, volume: p.volume, cost: p.cost });
    else {
      row.volume += p.volume;
      row.cost = row.cost === null || p.cost === null ? null : row.cost + p.cost;
    }
  }
  return [...rows.values()];
}

/** One of our numbers on the account, removed ones too. Days are the earliest or latest a moment can be, see whatsapp_spend_scope. */
export interface OwnNumber {
  id: string; phone_number_id: string; digits: string; connected: boolean;
  addedFrom: string; addedTo: string;
  /** In use here without a break after this day; null: removed. */
  since: string | null;
}
/** A number of ours in another workspace: first added there, and in use there without a break after `since` (null: not there now). */
export type HeldElsewhere = Record<string, { first: string; since: string | null }>;

interface Scope {
  /** Only our own numbers count on this day. */
  shared: (day: string) => boolean;
  /** The first day of a new rule, to cut weeks at. */
  border: string | null;
  /** Every connected number of ours can be recognised in Meta's answer. */
  allKnown: boolean;
  /** The id of our number for a point; null: not ours; undefined: it may be ours, that cannot be known. */
  numberOf: (p: Pick<SpendPoint, 'phone' | 'day'>) => string | null | undefined;
}

/** Meta names a number by its digits; its id is taken too, because Meta's page does not say which. */
export function scopeOf(numbers: OwnNumber[], sharedFrom: string | null, first: boolean, held: HeldElsewhere): Scope {
  const mine = [...numbers].sort((a, b) => Number(b.connected) - Number(a.connected));
  const ours = (n: OwnNumber, day: string): boolean | undefined => {
    const other = held[n.phone_number_id];
    if (!other || (n.since && day > n.since)) return true;
    if (n.addedTo < other.first) {
      // We had it first: ours until it was added there, theirs since they have it without a break.
      if (day < other.first) return true;
      return other.since && day > other.since ? false : undefined;
    }
    return day < n.addedFrom ? false : undefined;
  };
  return {
    shared: (day) => sharedFrom !== null && !(first && day < sharedFrom),
    border: first ? sharedFrom : null,
    allKnown: mine.every((n) => !n.connected || n.digits !== ''),
    numberOf: ({ phone, day }) => {
      if (!phone) return null;
      let unsure = false;
      for (const n of mine) {
        if (n.phone_number_id !== phone && n.digits !== phone) continue;
        const own = ours(n, day);
        if (own) return n.id;
        if (own === undefined) unsure = true;
      }
      return unsure ? undefined : null;
    },
  };
}

interface Account { accountId: string; wabaId: string; token: string; now: number; apiBase: string }

const inWorkspace = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** Everything that writes the days of one account waits here, so two runs at once cannot lock rows in a different order. */
const lockAccount = (tx: TenantTransaction, { accountId, wabaId }: Account) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`whatsapp-spend:${accountId}:${wabaId}`}, 0))`;

/** Whose days are whose. Days read as a whole that are shared after all are not shown until they were read by number. */
async function loadScope(account: Account): Promise<Scope> {
  const { accountId, wabaId } = account;
  return inWorkspace(accountId, async (tx) => {
    await lockAccount(tx, account);
    // Once shared it stays so, also when nothing of the other workspace is left to see.
    const [row] = await tx.$queryRaw<{ shared_from: string | null; held: HeldElsewhere }[]>`
      SELECT LEAST(s.shared_from, (SELECT min(day) FROM whatsapp_cost_reads
        WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND own_numbers_only))::text AS shared_from, s.held
      FROM whatsapp_spend_scope(${wabaId}) s`;
    let first = false;
    if (row.shared_from) {
      // We were here first when we read this account before that day.
      const [was] = await tx.$queryRaw<{ first: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM whatsapp_message_costs WHERE account_id=${accountId}::uuid AND waba_id=${wabaId}
            AND (synced_at AT TIME ZONE 'UTC')::date < ${row.shared_from}::date)
          OR EXISTS (SELECT 1 FROM whatsapp_cost_reads WHERE account_id=${accountId}::uuid AND waba_id=${wabaId}
            AND known AND NOT own_numbers_only AND day < ${row.shared_from}::date) AS first`;
      first = was.first;
      await tx.$executeRaw`UPDATE whatsapp_cost_reads SET known=false, tries=0 WHERE account_id=${accountId}::uuid AND waba_id=${wabaId}
        AND known AND NOT own_numbers_only AND (NOT ${first} OR day >= ${row.shared_from}::date)`;
    }
    const numbers = await tx.$queryRaw<OwnNumber[]>`
      SELECT id::text, phone_number_id, coalesce(display_phone_number, '') AS digits, status='connected' AS connected,
        ((coalesce(LEAST(created_at, connected_at), 'epoch') - interval '10 hours') AT TIME ZONE 'UTC')::date::text AS "addedFrom",
        ((coalesce(created_at, connected_at, now()) + interval '13 hours') AT TIME ZONE 'UTC')::date::text AS "addedTo",
        CASE WHEN NOT (status='disconnected' AND coalesce(access_token,'')='')
          THEN ((connected_at + interval '13 hours') AT TIME ZONE 'UTC')::date::text END AS since
      FROM whatsapp_config WHERE account_id=${accountId}::uuid AND waba_id=${wabaId}`;
    return scopeOf(numbers, row.shared_from, first, row.held);
  });
}

/** Meta's answer for one week, before anything stored is touched. Null: Meta gave no figures field, so nothing is known. */
async function readWeek({ wabaId, token, now, apiBase }: Account, scope: Scope, slice: DaySlice, dimensions: string) {
  // A number of ours that we could not recognise would be left out: ask again once its digits are known.
  if (scope.shared(slice.to) && !scope.allKnown) throw new MetaReadError('own_number_unknown');
  const read = await readPricingPages(spendUrl(wabaId, slice, dimensions, now, apiBase), token, apiBase);
  if (!read.answered) {
    console.warn('[message-costs] a week was not read', { category: 'no_analytics' });
    return null;
  }
  const { points, clean } = spendPoints(read.pages, slice);
  // Figures without any number, although asked for: Meta names the field in a way we do not know.
  if (dimensions.includes('PHONE') && points.length && points.every((p) => !p.phone)) throw new MetaReadError('no_numbers');
  return { points, currency: read.currency, pages: read.pages.length, complete: !read.cutOff && clean, days: new Set(points.map((p) => p.day)) };
}

/** One week by country. Every day is decided on what is stored for it now, and written, in one transaction. Returns rows and pages read. */
async function syncCountries(account: Account, scope: Scope, slice: DaySlice): Promise<{ rows: number; pages: number }> {
  const { accountId, wabaId } = account;
  const shared = scope.shared(slice.to);
  const read = await readWeek(account, scope, slice, shared ? 'PRICING_CATEGORY,PRICING_TYPE,COUNTRY,PHONE' : 'PRICING_CATEGORY,PRICING_TYPE,COUNTRY');
  if (!read) return { rows: 0, pages: 1 };
  const complete = read.complete && (!shared || read.points.every((p) => p.phone !== ''));
  const unsure = new Set(shared ? read.points.filter((p) => scope.numberOf(p) === undefined).map((p) => p.day) : []);
  const ours = shared ? read.points.filter((p) => scope.numberOf(p)) : read.points;
  const rows: MessageCostRow[] = sumBy(ours, ({ day, category, pricingType, country }) => ({ day, category, pricingType, country }));
  return inWorkspace(accountId, async (tx) => {
    await lockAccount(tx, account);
    const before = await tx.$queryRaw<{ day: string; read: boolean; known: boolean; own: boolean; stored: boolean }[]>`
      SELECT d AS day, r.day IS NOT NULL AS read, coalesce(r.known, false) AS known, coalesce(r.own_numbers_only, false) AS own,
        EXISTS (SELECT 1 FROM whatsapp_message_costs c WHERE c.account_id=${accountId}::uuid AND c.waba_id=${wabaId} AND c.day=d::date) AS stored
      FROM unnest(${daysOf(slice)}::text[]) d
      LEFT JOIN whatsapp_cost_reads r ON r.account_id=${accountId}::uuid AND r.waba_id=${wabaId} AND r.day=d::date`;
    const replace = new Set<string>(), raise = new Set<string>();
    const marks: { day: string; known: boolean; complete: boolean }[] = [];
    for (const b of before) {
      // What is stored counts the same numbers as this answer: nothing yet, the whole account both times, or our own both times.
      const alike = !b.stored || !shared || (b.known && b.own);
      if (unsure.has(b.day)) marks.push({ day: b.day, known: false, complete: false });
      else if (complete && (read.days.has(b.day) || !b.stored)) { replace.add(b.day); marks.push({ day: b.day, known: true, complete: true }); }
      else if (!alike) marks.push({ day: b.day, known: false, complete: false });
      else if (!complete) { raise.add(b.day); marks.push({ day: b.day, known: true, complete: false }); }
      // A whole answer without a day that has figures: they stay, and so does what was known of the day.
      else if (!b.known) marks.push({ day: b.day, known: true, complete: false });
    }
    if (replace.size) await tx.$executeRaw`DELETE FROM whatsapp_message_costs
      WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND day = ANY(${[...replace]}::text[]::date[])`;
    const fresh = rows.filter((r) => replace.has(r.day)), more = rows.filter((r) => raise.has(r.day));
    if (fresh.length) await insertMessageCosts(tx, accountId, wabaId, read.currency, fresh);
    if (more.length) await insertMessageCosts(tx, accountId, wabaId, read.currency, more, true);
    if (marks.length) await tx.$executeRaw`
      INSERT INTO whatsapp_cost_reads (account_id, waba_id, day, known, complete, own_numbers_only)
      SELECT ${accountId}::uuid, ${wabaId}, m.day, m.known, m.complete, ${shared} FROM jsonb_to_recordset(${JSON.stringify(marks)}::jsonb) AS m(day date, known boolean, complete boolean)
      ON CONFLICT (account_id, waba_id, day) DO UPDATE SET known=EXCLUDED.known, complete=EXCLUDED.complete, own_numbers_only=EXCLUDED.own_numbers_only, read_at=now()`;
    return { rows: fresh.length + more.length, pages: read.pages };
  });
}

/** The same week by number. What Meta reports for a number that is not ours is not stored: the page shows it as "Without a number". */
async function syncNumbers(account: Account, scope: Scope, slice: DaySlice): Promise<number> {
  const { accountId, wabaId } = account;
  const read = await readWeek(account, scope, slice, 'PRICING_CATEGORY,PRICING_TYPE,PHONE');
  if (!read) return 1;
  const complete = read.complete && scope.allKnown;
  const rows = sumBy(read.points, (p) => {
    const number = scope.numberOf(p);
    return number ? { day: p.day, category: p.category, pricing_type: p.pricingType, number } : null;
  });
  await inWorkspace(accountId, async (tx) => {
    await lockAccount(tx, account);
    if (complete && read.days.size) await tx.$executeRaw`DELETE FROM whatsapp_number_costs
      WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND day = ANY(${[...read.days]}::text[]::date[])`;
    // After a whole answer nothing is left to conflict with; one that was cut off only raises what is there.
    if (rows.length) await tx.$executeRaw`
      INSERT INTO whatsapp_number_costs AS t (account_id, waba_id, whatsapp_config_id, day, category, pricing_type, volume, cost, currency)
      SELECT ${accountId}::uuid, ${wabaId}, x.number, x.day, x.category, x.pricing_type, x.volume, x.cost, ${read.currency}
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(number uuid, day date, category text, pricing_type text, volume bigint, cost numeric)
      ON CONFLICT (account_id, day, waba_id, whatsapp_config_id, category, pricing_type) DO UPDATE SET
        volume = EXCLUDED.volume, cost = EXCLUDED.cost, currency = EXCLUDED.currency, synced_at = now()
      WHERE EXCLUDED.volume >= t.volume AND (t.cost IS NULL OR (EXCLUDED.cost >= t.cost AND EXCLUDED.currency IS NOT DISTINCT FROM t.currency))`;
    await tx.$executeRaw`UPDATE whatsapp_cost_reads SET numbers_complete=${complete}
      WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND day = ANY(${daysOf(slice)}::text[]::date[])`;
  });
  return read.pages;
}

/** Weeks cut at the first shared day, so all days of a week follow the same rule. */
const weeksIn = (scope: Scope, from: string, to: string): DaySlice[] => (scope.border && scope.border > from && scope.border <= to
  ? [...weeksOf(scope.border, to), ...weeksOf(from, addDays(scope.border, -1))] : weeksOf(from, to));

/** The last 35 days and today; tomorrow too, because an account's day can begin before UTC's. */
const recentWeeks = (scope: Scope, now: number) => weeksIn(scope, utcDay(now - MESSAGE_COST_LOOKBACK_DAYS * 24 * HOUR_MS), addDays(utcDay(now), 1));

/** The last 35 days of one account by country. Returns the rows stored. */
export async function syncRecentDays(account: Account): Promise<number> {
  const scope = await loadScope(account);
  let stored = 0;
  for (const slice of recentWeeks(scope, account.now)) stored += (await syncCountries(account, scope, slice)).rows;
  return stored;
}

/** A day without a whole answer, by country or (`numbersToo`) by number. */
const unfinished = (numbersToo: boolean) => Prisma.sql`(r.day IS NULL OR NOT r.known OR NOT r.complete OR (${numbersToo} AND r.numbers_complete IS NOT TRUE))`;

/**
 * The next older week to read. It ends at the newest day that was asked for least often, so days never read come first and one that is
 * always cut off holds nothing up; after MAX_TRIES it is left as it is.
 */
async function nextOlderWeek({ accountId, wabaId, now }: Account, scope: Scope, numbersToo: boolean): Promise<DaySlice | null> {
  const newest = utcDay(now - (MESSAGE_COST_LOOKBACK_DAYS + 1) * 24 * HOUR_MS), oldest = utcDay(now - HISTORY_DAYS * 24 * HOUR_MS);
  const [row] = await inWorkspace(accountId, (tx) => tx.$queryRaw<{ day: string }[]>`
    SELECT d::date::text AS day FROM generate_series(${oldest}::date, ${newest}::date, interval '1 day') d
    LEFT JOIN whatsapp_cost_reads r ON r.account_id=${accountId}::uuid AND r.waba_id=${wabaId} AND r.day=d::date
    WHERE ${unfinished(numbersToo)} AND coalesce(r.tries, 0) < ${MAX_TRIES}
    ORDER BY coalesce(r.tries, 0), d DESC LIMIT 1`);
  if (!row) return null;
  const from = addDays(row.day, 1 - SLICE_DAYS);
  return weeksIn(scope, from < oldest ? oldest : from, row.day)[0];
}

/** Counts the days of an older week that were asked for and are still not whole. */
const countTry = (account: Account, slice: DaySlice, numbersToo: boolean) => inWorkspace(account.accountId, async (tx) => {
  await lockAccount(tx, account);
  await tx.$executeRaw`
    INSERT INTO whatsapp_cost_reads AS r (account_id, waba_id, day, known, complete, own_numbers_only, tries)
    SELECT ${account.accountId}::uuid, ${account.wabaId}, d::date, false, false, false, 1 FROM unnest(${daysOf(slice)}::text[]) d
    ON CONFLICT (account_id, waba_id, day) DO UPDATE SET tries=r.tries + 1 WHERE ${unfinished(numbersToo)}`;
});

/** Which of the recent weeks are read by number in this run besides the newest: those not split yet, else one, a different one each day. */
async function weeksToSplit({ accountId, wabaId, now }: Account, weeks: DaySlice[]): Promise<DaySlice[]> {
  const [row] = await inWorkspace(accountId, (tx) => tx.$queryRaw<{ days: string[] }[]>`
    SELECT ARRAY(SELECT day::text FROM whatsapp_cost_reads WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND known AND numbers_complete IS NOT TRUE) AS days`);
  const open = weeks.filter((w) => row.days.some((day) => day >= w.from && day <= w.to));
  return open.length ? open : weeks.length ? [weeks[Math.floor(now / (24 * HOUR_MS)) % weeks.length]] : [];
}

/**
 * After the spend alert: days by number, then older weeks by country and by number, until PAGES_PER_RUN pages were read. The accounts take
 * turns at being first. Returns the accounts looked at and the ones Meta refused.
 */
export async function syncSpendHistory(accountId: string, options: { now?: number; apiBase?: string } = {}) {
  const now = options.now ?? Date.now();
  const all = await costSyncNumbers(accountId);
  const turn = all.length ? Math.floor(now / (24 * HOUR_MS)) % all.length : 0;
  const wabas = [...all.slice(turn), ...all.slice(0, turn)];
  let left = PAGES_PER_RUN;
  const refusals = new Set<string>();
  const attempt = async (wabaId: string, work: () => Promise<void>) => {
    try { await work(); } catch (err) {
      if (!(err instanceof MetaReadError)) throw err;
      refusals.add(wabaId);
      console.warn('[message-costs] spend by number or older days skipped until tomorrow', { category: err.category });
    }
  };
  // Every account has its last 35 days by number before one of them goes further back.
  const further: { account: Account; scope: Scope; byNumberToo: boolean }[] = [];
  for (const row of wabas) {
    if (left <= 0) break;
    await attempt(row.waba_id, async () => {
      const account: Account = { accountId, wabaId: row.waba_id, token: costSyncToken(row), now, apiBase: options.apiBase ?? WHATSAPP_GRAPH_BASE };
      const scope = await loadScope(account);
      const next = { account, scope, byNumberToo: false };
      // Figures by country go on when Meta refuses the question by number.
      further.push(next);
      const [newest, ...others] = recentWeeks(scope, now);
      left--;
      left -= (await syncNumbers(account, scope, newest)) - 1;
      // Today goes on while Meta is asked: the newest week by country once more, or its numbers could add up to more than the total.
      left -= (await syncCountries(account, scope, newest)).pages;
      for (const slice of await weeksToSplit(account, others)) if (left > 0) left -= await syncNumbers(account, scope, slice);
      next.byNumberToo = true;
    });
  }
  for (const { account, scope, byNumberToo } of further) await attempt(account.wabaId, async () => {
    while (left > 0) {
      const older = await nextOlderWeek(account, scope, byNumberToo);
      if (!older) break;
      try {
        left--;
        left -= (await syncCountries(account, scope, older)).pages - 1;
        if (byNumberToo) left -= await syncNumbers(account, scope, older);
      } finally {
        // Also when Meta refuses: the next run then begins with another week.
        await countTry(account, older, byNumberToo);
      }
    }
  });
  return { wabas: wabas.length, skipped: refusals.size };
}
