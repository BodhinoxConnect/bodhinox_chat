/**
 * Reading Meta's figures for the spend report (backlog 321, only while WHATSAPP_SPEND_REPORT_ENABLED is on), part of the daily
 * whatsapp.message_cost_sync job:
 *   syncRecentDays  the last 35 days by country, into whatsapp_message_costs (instead of the one long question of message-cost-sync.ts);
 *   syncSpendHistory  after the spend alert: the same days by number, into whatsapp_number_costs, then one older month, by country and
 *                     by number, until a year is read.
 *
 * Days are read in weeks, each asked for with a day more on both sides, and only the week's own days are kept: Meta cuts days at the
 * WhatsApp account's own midnight, so a day at the edge can come back cut, or in two answers. Every day therefore comes from one answer.
 * whatsapp_cost_reads notes each day read, also one without messages, and whether Meta's answer was read to its end.
 *
 * Meta answers for the whole WhatsApp account. When another workspace uses the account too (whatsapp_spend_scope), only points of this
 * workspace's own numbers are kept, by country as well, and days read before that was known are read again.
 *
 * A Meta error ends the reading of that account until tomorrow and leaves the figures of the days not read yet as they were; a database
 * error throws so the job retries. Tokens, Meta's answers and numbers are never logged.
 */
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
/** Days of the older month one run reads. */
const HISTORY_RUN_DAYS = 30;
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

/** Which numbers of an account are this workspace's, and since when. */
interface Scope {
  /** Another workspace uses the account too. */
  shared: boolean;
  /** Every number of ours can be recognised in Meta's answer. */
  allKnown: boolean;
  /** The id of our number for a point, or null. */
  numberOf: (p: SpendPoint) => string | null;
}

/** One of our numbers on the account, removed ones too. */
export interface OwnNumber { id: string; phone_number_id: string; digits: string; connected: boolean; since: string | null }

/** Meta names a number by its digits; its id is taken too, because Meta's page does not say which. */
export function scopeOf(numbers: OwnNumber[], shared: boolean, heldElsewhere: string[]): Scope {
  const mine = numbers.filter((n) => n.connected || !heldElsewhere.includes(n.phone_number_id))
    .sort((a, b) => Number(b.connected) - Number(a.connected));
  return {
    shared,
    allKnown: mine.every((n) => !n.connected || n.digits !== ''),
    numberOf: ({ phone, day }) => {
      if (!phone) return null;
      const n = mine.find((row) => row.phone_number_id === phone || row.digits === phone);
      if (!n) return null;
      // A number another workspace had before: only from the day after it was connected here.
      if (heldElsewhere.includes(n.phone_number_id) && (!n.since || day <= n.since)) return null;
      return n.id;
    },
  };
}

interface Account { accountId: string; wabaId: string; token: string; now: number; apiBase: string }

const inWorkspace = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** The account's scope. When it turns out to be shared, days read as a whole count as not read: they hold other workspaces' figures. */
async function loadScope({ accountId, wabaId }: Account): Promise<Scope> {
  return inWorkspace(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ shared: boolean; held: string[] }[]>`
      SELECT s.shared OR EXISTS (SELECT 1 FROM whatsapp_cost_reads r
          WHERE r.account_id=${accountId}::uuid AND r.waba_id=${wabaId} AND r.own_numbers_only) AS shared, s.held_elsewhere AS held
      FROM whatsapp_spend_scope(${wabaId}) s`;
    if (row.shared) await tx.$executeRaw`DELETE FROM whatsapp_cost_reads
      WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND NOT own_numbers_only`;
    const numbers = await tx.$queryRaw<OwnNumber[]>`
      SELECT id::text, phone_number_id, coalesce(display_phone_number, '') AS digits, status='connected' AS connected,
        (coalesce(connected_at, created_at) AT TIME ZONE 'UTC')::date::text AS since
      FROM whatsapp_config WHERE account_id=${accountId}::uuid AND waba_id=${wabaId}`;
    return scopeOf(numbers, row.shared, row.held);
  });
}

/** Meta's answer for one week, checked before anything stored is touched. */
async function readWeek({ wabaId, token, now, apiBase }: Account, scope: Scope, slice: DaySlice, dimensions: string) {
  // On a shared account a number of ours that we could not recognise would be left out: ask again once its digits are known.
  if (scope.shared && !scope.allKnown) throw new MetaReadError('own_number_unknown');
  const read = await readPricingPages(spendUrl(wabaId, slice, dimensions, now, apiBase), token, apiBase);
  const { points, clean } = spendPoints(read.pages, slice);
  // Figures without any number, although asked for: Meta names the field in a way we do not know. Nothing may be replaced by that.
  if (dimensions.includes('PHONE') && points.length && points.every((p) => !p.phone)) throw new MetaReadError('no_numbers');
  return { points, currency: read.currency, complete: !read.cutOff && clean };
}

/** One week by country. A complete answer replaces its days, so a row Meta no longer reports is not added to the new ones. */
async function syncCountries(account: Account, scope: Scope, slice: DaySlice): Promise<number> {
  const { accountId, wabaId } = account;
  const read = await readWeek(account, scope, slice, scope.shared ? 'PRICING_CATEGORY,PRICING_TYPE,COUNTRY,PHONE' : 'PRICING_CATEGORY,PRICING_TYPE,COUNTRY');
  const { points } = read;
  const ours = scope.shared ? points.filter((p) => scope.numberOf(p) !== null) : points;
  const complete = read.complete && (!scope.shared || points.every((p) => p.phone !== ''));
  const rows: MessageCostRow[] = sumBy(ours, ({ day, category, pricingType, country }) => ({ day, category, pricingType, country }));
  await inWorkspace(accountId, async (tx) => {
    // A shared account's days may still hold the whole account's figures: they always go.
    const replaced = scope.shared ? daysOf(slice) : complete ? [...new Set(rows.map((r) => r.day))] : [];
    if (replaced.length) await tx.$executeRaw`DELETE FROM whatsapp_message_costs
      WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND day = ANY(${replaced}::text[]::date[])`;
    if (rows.length) await insertMessageCosts(tx, accountId, wabaId, read.currency, rows);
    await tx.$executeRaw`
      INSERT INTO whatsapp_cost_reads (account_id, waba_id, day, complete, own_numbers_only)
      SELECT ${accountId}::uuid, ${wabaId}, d::date, ${complete}, ${scope.shared} FROM unnest(${daysOf(slice)}::text[]) d
      ON CONFLICT (account_id, waba_id, day) DO UPDATE SET complete=EXCLUDED.complete, own_numbers_only=EXCLUDED.own_numbers_only, read_at=now()`;
  });
  return rows.length;
}

/** The same week by number. What Meta reports for a number that is not ours is not stored: the page shows it as "Without a number". */
async function syncNumbers(account: Account, scope: Scope, slice: DaySlice): Promise<number> {
  const { accountId, wabaId } = account;
  const read = await readWeek(account, scope, slice, 'PRICING_CATEGORY,PRICING_TYPE,PHONE');
  const { points } = read;
  const complete = read.complete && scope.allKnown;
  const rows = sumBy(points, (p) => {
    const number = scope.numberOf(p);
    return number === null ? null : { day: p.day, category: p.category, pricing_type: p.pricingType, number };
  });
  await inWorkspace(accountId, async (tx) => {
    const replaced = scope.shared ? daysOf(slice) : complete ? [...new Set(points.map((p) => p.day))] : [];
    if (replaced.length) await tx.$executeRaw`DELETE FROM whatsapp_number_costs
      WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND day = ANY(${replaced}::text[]::date[])`;
    if (rows.length) await tx.$executeRaw`
      INSERT INTO whatsapp_number_costs (account_id, waba_id, whatsapp_config_id, day, category, pricing_type, volume, cost, currency)
      SELECT ${accountId}::uuid, ${wabaId}, x.number, x.day, x.category, x.pricing_type, x.volume, x.cost, ${read.currency}
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(number uuid, day date, category text, pricing_type text, volume bigint, cost numeric)
      ON CONFLICT (account_id, day, waba_id, whatsapp_config_id, category, pricing_type) DO UPDATE SET
        volume = EXCLUDED.volume, cost = EXCLUDED.cost, currency = EXCLUDED.currency, synced_at = now()`;
    await tx.$executeRaw`UPDATE whatsapp_cost_reads SET numbers_complete=${complete}
      WHERE account_id=${accountId}::uuid AND waba_id=${wabaId} AND day = ANY(${daysOf(slice)}::text[]::date[])`;
  });
  return rows.length;
}

/** The last 35 days and today; tomorrow too, because an account's day can begin before UTC's. */
const recentWeeks = (now: number) => weeksOf(utcDay(now - MESSAGE_COST_LOOKBACK_DAYS * 24 * HOUR_MS), addDays(utcDay(now), 1));

/** The last 35 days of one account by country. Returns the rows stored. */
export async function syncRecentDays(account: Account): Promise<number> {
  const scope = await loadScope(account);
  let stored = 0;
  for (const slice of recentWeeks(account.now)) stored += await syncCountries(account, scope, slice);
  return stored;
}

/** The next older month to read: it ends at the newest day not read yet, days never read first. Null when the year is read. */
async function nextOlderDays({ accountId, wabaId, now }: Account): Promise<DaySlice | null> {
  const newest = utcDay(now - (MESSAGE_COST_LOOKBACK_DAYS + 1) * 24 * HOUR_MS), oldest = utcDay(now - HISTORY_DAYS * 24 * HOUR_MS);
  const [row] = await inWorkspace(accountId, (tx) => tx.$queryRaw<{ day: string }[]>`
    SELECT d::date::text AS day FROM generate_series(${oldest}::date, ${newest}::date, interval '1 day') d
    LEFT JOIN whatsapp_cost_reads r ON r.account_id=${accountId}::uuid AND r.waba_id=${wabaId} AND r.day=d::date
    WHERE r.day IS NULL OR r.numbers_complete IS NULL
    ORDER BY (r.day IS NULL) DESC, d DESC LIMIT 1`);
  if (!row) return null;
  const from = addDays(row.day, 1 - HISTORY_RUN_DAYS);
  return { from: from < oldest ? oldest : from, to: row.day };
}

/** The last 35 days by number, then one older month by country and by number. Returns the accounts read and the ones Meta refused. */
export async function syncSpendHistory(accountId: string, options: { now?: number; apiBase?: string } = {}) {
  const wabas = await costSyncNumbers(accountId);
  let skipped = 0;
  for (const row of wabas) {
    try {
      const account: Account = { accountId, wabaId: row.waba_id, token: costSyncToken(row), now: options.now ?? Date.now(), apiBase: options.apiBase ?? WHATSAPP_GRAPH_BASE };
      const scope = await loadScope(account);
      // Figures by country go on when Meta refuses the question by number.
      let refused: MetaReadError | null = null;
      const byNumber = async (slice: DaySlice) => {
        if (refused) return;
        try { await syncNumbers(account, scope, slice); } catch (err) {
          if (!(err instanceof MetaReadError)) throw err;
          refused = err;
        }
      };
      const recent = recentWeeks(account.now);
      for (const slice of recent) await byNumber(slice);
      // Today goes on while Meta is asked: the newest week by country once more, or its numbers could add up to more than the total.
      if (!refused) await syncCountries(account, scope, recent[0]);
      const older = await nextOlderDays(account);
      for (const slice of older ? weeksOf(older.from, older.to) : []) {
        await syncCountries(account, scope, slice);
        await byNumber(slice);
      }
      if (refused) throw refused;
    } catch (err) {
      if (!(err instanceof MetaReadError)) throw err;
      skipped++;
      console.warn('[message-costs] spend by number or older days skipped until tomorrow', { category: err.category });
    }
  }
  return { wabas: wabas.length, skipped };
}
