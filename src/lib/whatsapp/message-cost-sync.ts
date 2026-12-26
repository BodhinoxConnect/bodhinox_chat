/**
 * Daily message cost sync (whatsapp.message_cost_sync): Meta's own figures for what each workspace's
 * WhatsApp messages cost, from the WhatsApp Business Account's `pricing_analytics` field
 * (GET /{waba_id}?fields=currency,pricing_analytics.start().end().granularity(DAILY).dimensions(...)),
 * stored per day, pricing category, pricing type and country in whatsapp_message_costs.
 *
 * One job per workspace per UTC day (dedupe key). Each run re-reads the last 35 days, so late figures
 * land and a new workspace has this month and the last 30 days at once; rows are upserted, so a rerun
 * changes nothing. A Meta error or timeout for one WABA is logged as a fixed category and that WABA is
 * retried tomorrow; a database error throws so the job retries. Tokens and Meta messages are never logged.
 *
 * An answer longer than PAGE_CAP pages is cut off: that is logged. With WHATSAPP_SPEND_REPORT_ENABLED on, the same days are read in
 * weeks instead (spend-sync.ts), so an answer is not cut off, and a day that still was is marked.
 */
import { whatsappSpendReportEnabled } from '@/lib/analytics/spend-config';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueJob } from '@/lib/jobs/queue';
import { decrypt } from './encryption';
import { WHATSAPP_GRAPH_BASE } from './graph-version';
import { orderNumbers, type SenderConfigRow } from './sender-config';

export const MESSAGE_COST_SYNC_JOB = 'whatsapp.message_cost_sync';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Days re-read on every run: covers this month and the 30-day rate used for campaign estimates. */
export const MESSAGE_COST_LOOKBACK_DAYS = 35;
const SCHEDULE_CHECK_MS = 60 * 60 * 1000;
const META_TIMEOUT_MS = 15_000;
const PAGE_CAP = 10;
const ENUM = /^[a-z_]{1,40}$/;

export interface MessageCostRow {
  day: string;
  category: string;
  pricingType: string;
  country: string;
  volume: number;
  /** Approximate charge in the WABA's currency (major units, as Meta reports it); null when Meta sends none. */
  cost: number | null;
}

/** One job per workspace per UTC day. */
export function messageCostSyncDedupeKey(accountId: string, now: number): string {
  return `whatsapp-message-costs:${accountId}:${Math.floor(now / DAY_MS)}`;
}

let lastScheduleCheck = Number.NEGATIVE_INFINITY;

/** Queue today's sync for every workspace with a connected number. Returns how many were offered. */
export async function scheduleMessageCostSync(now: number = Date.now(), force = false): Promise<number> {
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  // The health sync's fixed projection: connected numbers' workspace and id, never a token.
  const numbers = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT DISTINCT account_id FROM crm_whatsapp_numbers_for_health_sync()`;
  for (const { account_id } of numbers)
    await enqueueJob(MESSAGE_COST_SYNC_JOB, {}, { tenantId: account_id, dedupeKey: messageCostSyncDedupeKey(account_id, now), maxAttempts: 3 });
  lastScheduleCheck = now;
  return numbers.length;
}

/** Test hook: forget when the scheduler last looked. */
export function resetMessageCostScheduleForTests(): void {
  lastScheduleCheck = Number.NEGATIVE_INFINITY;
}

/** The request URL for one WABA: whole UTC days from `lookback` days ago up to now. */
export function pricingAnalyticsUrl(wabaId: string, now: number, apiBase: string = WHATSAPP_GRAPH_BASE): string {
  const end = Math.floor(now / 1000);
  const start = Math.floor(now / DAY_MS - MESSAGE_COST_LOOKBACK_DAYS) * (DAY_MS / 1000);
  return `${apiBase}/${wabaId}?fields=currency,pricing_analytics.start(${start}).end(${end}).granularity(DAILY)`
    + '.dimensions(PRICING_CATEGORY,PRICING_TYPE,COUNTRY)';
}

export interface DataPoint {
  start?: unknown; end?: unknown; country?: unknown; phone_number?: unknown; phone?: unknown;
  pricing_type?: unknown; pricing_category?: unknown; volume?: unknown; cost?: unknown;
}
export interface AnalyticsPage { data?: { data_points?: DataPoint[] }[]; paging?: { next?: unknown } }

/** One data point checked: null for an unknown category or type, or a bad time or count. A missing country is 'ZZ', a missing cost null. */
export function parsePoint(p: DataPoint) {
  const start = Number(p.start), end = Number(p.end), volume = Number(p.volume);
  const category = typeof p.pricing_category === 'string' ? p.pricing_category.toLowerCase() : '';
  const pricingType = typeof p.pricing_type === 'string' ? p.pricing_type.toLowerCase() : '';
  if (!Number.isFinite(start) || !Number.isFinite(end) || !ENUM.test(category) || !ENUM.test(pricingType)) return null;
  if (!Number.isSafeInteger(volume) || volume < 0) return null;
  const country = typeof p.country === 'string' && /^[A-Z]{2}$/.test(p.country) ? p.country : 'ZZ';
  const cost = typeof p.cost === 'number' && Number.isFinite(p.cost) && p.cost >= 0 ? p.cost : null;
  return { start, end, category, pricingType, country, volume, cost };
}

/**
 * Meta's data points as rows, one per day, category, type and country (summed). The day is the UTC date
 * of the middle of the point's span, so a day that starts at the WABA's local midnight keeps its date.
 * Points with an unknown category or type, or a bad count, are skipped; a missing country is 'ZZ'.
 */
export function pricingRows(pages: AnalyticsPage[]): MessageCostRow[] {
  const rows = new Map<string, MessageCostRow>();
  for (const page of pages) for (const series of page.data ?? []) for (const p of series.data_points ?? []) {
    const point = parsePoint(p);
    if (!point) continue;
    const { start, end, category, pricingType, country, volume, cost } = point;
    const day = new Date(((start + end) / 2) * 1000).toISOString().slice(0, 10);
    const key = `${day}|${category}|${pricingType}|${country}`;
    const row = rows.get(key);
    if (row) {
      row.volume += volume;
      row.cost = row.cost === null && cost === null ? null : (row.cost ?? 0) + (cost ?? 0);
    } else rows.set(key, { day, category, pricingType, country, volume, cost });
  }
  return [...rows.values()].sort((a, b) => `${a.day}${a.category}${a.pricingType}${a.country}`.localeCompare(`${b.day}${b.category}${b.pricingType}${b.country}`));
}

export class MetaReadError extends Error {
  constructor(readonly category: string) { super(category); this.name = 'MetaReadError'; }
}

/**
 * Reads one pricing analytics question (every page, bounded). `cutOff`: Meta had more pages than were read. `answered`: the first page had
 * the figures' field; without it nothing is known, which is not the same as no messages.
 * Throws MetaReadError for a Meta error or timeout.
 */
export async function readPricingPages(url: string, token: string, apiBase: string) {
  const pages: AnalyticsPage[] = [];
  let currency: string | null = null;
  let next: string | null = url;
  let cutOff = false, answered = false;
  for (let n = 0; next && n < PAGE_CAP; n++) {
    let res: Response;
    try {
      res = await fetch(next, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(META_TIMEOUT_MS) });
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new MetaReadError(timeout ? 'timeout' : 'network');
    }
    if (!res.ok) throw new MetaReadError(`meta_${res.status}`);
    const body = (await res.json().catch(() => null)) as (AnalyticsPage & { currency?: unknown; pricing_analytics?: AnalyticsPage }) | null;
    if (!body || typeof body !== 'object') throw new MetaReadError('meta_body');
    // The first page nests the analytics under pricing_analytics; following pages are the edge itself.
    const page = n === 0 ? body.pricing_analytics ?? {} : body;
    if (n === 0) answered = typeof body.pricing_analytics === 'object' && body.pricing_analytics !== null;
    if (n === 0 && typeof body.currency === 'string' && /^[A-Z]{3}$/.test(body.currency)) currency = body.currency;
    pages.push(page);
    const link = page.paging?.next;
    next = typeof link === 'string' && link.startsWith(`${apiBase}/`) ? link : null;
    cutOff = typeof link === 'string' && (!next || n === PAGE_CAP - 1);
  }
  return { currency, pages, cutOff, answered };
}

/** Upserts one WABA's rows (worker role, the workspace's scope). Idempotent. */
export async function storeMessageCosts(accountId: string, wabaId: string, currency: string | null, rows: MessageCostRow[]): Promise<number> {
  if (!rows.length) return 0;
  return withTenant({ accountId, role: 'owner' }, (tx) => insertMessageCosts(tx, accountId, wabaId, currency, rows), getWorkerPrisma());
}

/** The upsert itself, inside the caller's worker transaction. `raiseOnly`: a stored volume or amount never gets smaller. */
export function insertMessageCosts(tx: TenantTransaction, accountId: string, wabaId: string, currency: string | null, rows: MessageCostRow[], raiseOnly = false): Promise<number> {
  return tx.$executeRaw`
    INSERT INTO whatsapp_message_costs AS t (account_id, waba_id, day, category, pricing_type, country, volume, cost, currency)
    SELECT ${accountId}::uuid, ${wabaId}, x.day, x.category, x.pricing_type, x.country, x.volume, x.cost, ${currency}
    FROM jsonb_to_recordset(${JSON.stringify(rows.map((r) => ({
      day: r.day, category: r.category, pricing_type: r.pricingType, country: r.country, volume: r.volume, cost: r.cost,
    })))}::jsonb) AS x(day date, category text, pricing_type text, country text, volume bigint, cost numeric)
    ON CONFLICT (account_id, waba_id, day, category, pricing_type, country) DO UPDATE SET
      volume = EXCLUDED.volume, cost = EXCLUDED.cost, currency = EXCLUDED.currency, synced_at = now()
    WHERE NOT ${raiseOnly} OR (EXCLUDED.volume >= t.volume AND (t.cost IS NULL OR (EXCLUDED.cost >= t.cost AND EXCLUDED.currency IS NOT DISTINCT FROM t.currency)))`;
}

/** The workspace's numbers, and one connected number with a token per WABA (default number's WABA first). */
export async function costSyncNumbers(accountId: string): Promise<(SenderConfigRow & { waba_id: string })[]> {
  const db = createAdminClient({ accountId, role: 'owner' });
  const { data, error } = await db.from('whatsapp_config').select('*').eq('account_id', accountId);
  if (error) throw new Error('Message cost sync number lookup failed');
  const seen = new Set<string>();
  return orderNumbers((data ?? []) as SenderConfigRow[]).filter((row): row is SenderConfigRow & { waba_id: string } => {
    if (row.status !== 'connected' || !row.access_token || !row.waba_id || !/^\d{1,32}$/.test(row.waba_id) || seen.has(row.waba_id)) return false;
    seen.add(row.waba_id);
    return true;
  });
}

/** The number's token, or a MetaReadError. */
export function costSyncToken(row: SenderConfigRow): string {
  try { return decrypt(row.access_token); } catch { throw new MetaReadError('token'); }
}

/**
 * Sync one workspace: the last 35 days of each WABA. Returns the WABAs read and skipped and the rows stored.
 */
export async function runMessageCostSync(accountId: string, options: { now?: number; apiBase?: string } = {}) {
  const now = options.now ?? Date.now();
  const apiBase = options.apiBase ?? WHATSAPP_GRAPH_BASE;
  const wabas = await costSyncNumbers(accountId);
  const inWeeks = whatsappSpendReportEnabled() ? await import('./spend-sync') : null;
  let stored = 0, skipped = 0;
  for (const row of wabas) {
    let read: Awaited<ReturnType<typeof readPricingPages>>;
    try {
      const token = costSyncToken(row);
      if (inWeeks) {
        stored += await inWeeks.syncRecentDays({ accountId, wabaId: row.waba_id, token, now, apiBase });
        continue;
      }
      read = await readPricingPages(pricingAnalyticsUrl(row.waba_id, now, apiBase), token, apiBase);
    } catch (err) {
      if (!(err instanceof MetaReadError)) throw err;
      skipped++;
      console.warn('[message-costs] WABA skipped until tomorrow', { category: err.category });
      continue;
    }
    if (read.cutOff) console.warn('[message-costs] Meta had more figures than were read', { category: 'cut_off' });
    stored += await storeMessageCosts(accountId, row.waba_id, read.currency, pricingRows(read.pages));
  }
  return { wabas: wabas.length, skipped, stored };
}
