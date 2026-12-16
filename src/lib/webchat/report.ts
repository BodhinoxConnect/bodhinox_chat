// Website chat report (v1.2-w8), behind WEBCHAT_ENABLED (checked at the routes): the Analytics
// "Website chat" page (/api/analytics/webchat), its CSV and the Overview card.
//
// Counts, durations and page / source names only: never a contact, visitor, token, conversation id or IP.
//
// Definitions:
// - visit (session) = a web_chat_sessions row, by started_at in the workspace time zone.
// - chat = a visit whose conversation_id is set (the visitor wrote during that visit).
// - lead = a visit with became_lead (details left in the pre-chat form). Lead rate = leads / visits.
// - first reply = the shared definition (src/lib/analytics/first-reply.ts) over web chat conversations:
//   waits starting in the range, their median, how many were answered and how many were not.
// - source = 'utm:' + utm_source when the page had one; '' (direct) without a referrer or when the
//   referrer is the site itself; else the referrer's host without a leading 'www.'.
// - page = page_url (origin and path; the query is never stored).
//
// Visits that never became a contact are deleted WEBCHAT_ORPHAN_DAYS after they were last seen
// (data-retention.ts), so visit counts are complete only from `completeFromDay`; before it there is
// no comparison with the previous period.
//
// Live queries, no rollup: each is one pass over a MATERIALIZED scope that is one range scan on
// web_chat_sessions_started_idx (account_id, started_at); report.load.test.ts is the proof.
//
// Runs in the caller's tenant transaction (RLS) and also names account_id. A member limited to some
// channels sees figures only when their scope includes website chat (webchatAccessSql).
import { Prisma } from '@prisma/client';

import { withoutJit } from '@/lib/analytics/calls';
import { firstRepliesSql, medianSecondsSql } from '@/lib/analytics/first-reply';
import { AnalyticsInputError } from '@/lib/analytics/queries';
import { addDays, bucketKeys, localDay, type AnalyticsRange } from '@/lib/analytics/range';
import { csvCell } from '@/lib/audience/csv-cell';
import { getEntitlements } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { channelAccessSql } from '@/lib/inbox/inbox-scope';
import { WEBCHAT_ORPHAN_DAYS, webchatEnabled } from './config';

/** Rows in the country, source and page lists. */
export const WEBCHAT_TOP = 10;

export interface WebchatTotals {
  sessions: number;
  chats: number;
  leads: number;
  leadRate: number | null;
  firstReplyMedianSeconds: number | null;
  firstReplyAnswered: number;
  firstReplyUnanswered: number;
}
export interface WebchatRow { key: string; sessions: number; chats: number; leads: number }
export type SourceKind = 'direct' | 'campaign' | 'search' | 'social' | 'referral';
export interface WebchatReport {
  totals: WebchatTotals;
  /** Null when the previous period starts before completeFromDay. */
  previous: WebchatTotals | null;
  series: WebchatRow[];
  /** An empty key is an unknown country, device or browser, or a direct visit. */
  countries: WebchatRow[];
  devices: WebchatRow[];
  browsers: WebchatRow[];
  sources: (WebchatRow & { kind: SourceKind })[];
  pages: WebchatRow[];
  /** The first local day whose visits are all still stored. */
  completeFromDay: string;
}
export interface WebchatFilters { widgetId?: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertFilters(filters: WebchatFilters): void {
  if (filters.widgetId != null && !UUID.test(filters.widgetId)) throw new AnalyticsInputError('Invalid widget');
}

/** Leads over visits; null without a visit. */
export function leadRate(leads: number, sessions: number): number | null {
  return sessions > 0 ? leads / sessions : null;
}

// The search sites themselves, not their mail or documents; the last one is the Google app on Android.
const SEARCH = /^((www|m|images|news|cn|html|lite|([a-z]{1,2}\.)?search)\.)?(google|bing|duckduckgo|yahoo|baidu|yandex)\.[a-z]{2,3}(\.[a-z]{2})?$|^com\.google\.android\.googlequicksearchbox$/;
const SOCIAL = /(^|\.)(facebook|instagram|twitter|x|linkedin|youtube|whatsapp|pinterest)\.com$|(^|\.)(t\.co|youtu\.be|wa\.me|lnkd\.in|pinterest\.[a-z.]+)$/;

/** What kind of source a source key is. */
export function sourceKind(key: string): SourceKind {
  if (!key) return 'direct';
  if (key.startsWith('utm:')) return 'campaign';
  if (SEARCH.test(key)) return 'search';
  return SOCIAL.test(key) ? 'social' : 'referral';
}

/**
 * SQL boolean: the member of this transaction may see website chat in `accountId` (the webchat branch of
 * channelAccessSql in src/lib/inbox/inbox-scope.ts; web_chat_sessions has no channel column). Owners,
 * admins and the worker always may. Names no row, so it is evaluated once per query.
 */
export function webchatAccessSql(accountId: string): Prisma.Sql {
  return Prisma.sql`(COALESCE(NULLIF(current_setting('app.account_role', true), ''), 'owner') NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes mcs WHERE mcs.account_id=${accountId}::uuid AND mcs.user_id=app_user_id())
    OR EXISTS (SELECT 1 FROM member_channel_scopes mcw WHERE mcw.account_id=${accountId}::uuid AND mcw.user_id=app_user_id() AND mcw.webchat))`;
}

const fromSql = (range: AnalyticsRange) => Prisma.sql`${range.from.toISOString()}::timestamptz`;
const toSql = (range: AnalyticsRange) => Prisma.sql`${range.to.toISOString()}::timestamptz`;

const bare = (host: string) => `regexp_replace(lower(${host}), '^www[.]', '')`;
const SOURCE = Prisma.raw(`CASE
  WHEN COALESCE(btrim(s.utm_source), '') <> '' THEN 'utm:' || lower(btrim(s.utm_source))
  WHEN COALESCE(s.referrer_host, '') = '' OR ${bare('s.referrer_host')} = ${bare("COALESCE(substring(s.page_url from '^https?://([^/:]+)'), '')")} THEN ''
  ELSE ${bare('s.referrer_host')} END`);

/** CTE `scope`: one row per visit in the range the member may see. Selects no contact, visitor or conversation id. */
function scopeCte(accountId: string, range: AnalyticsRange, filters: WebchatFilters): Prisma.Sql {
  return Prisma.sql`scope AS MATERIALIZED (
    SELECT (s.started_at AT TIME ZONE ${range.timezone}) AS local,
      s.conversation_id IS NOT NULL AS chat, s.became_lead AS lead,
      COALESCE(s.country, '') AS country, COALESCE(s.device, '') AS device, COALESCE(s.browser, '') AS browser,
      ${SOURCE} AS source, COALESCE(s.page_url, '') AS page
    FROM web_chat_sessions s
    WHERE s.account_id=${accountId}::uuid AND s.started_at >= ${fromSql(range)} AND s.started_at < ${toSql(range)}
      ${filters.widgetId ? Prisma.sql`AND s.web_widget_id=${filters.widgetId}::uuid` : Prisma.empty}
      AND ${webchatAccessSql(accountId)}
  )`;
}

const COUNTS = `count(*)::int AS sessions, count(*) FILTER (WHERE chat)::int AS chats, count(*) FILTER (WHERE lead)::int AS leads`;

/** Totals for the range: one pass over the visits, then the first replies of its web chat conversations. */
export async function webchatTotals(tx: TenantTransaction, accountId: string, range: AnalyticsRange,
  filters: WebchatFilters = {}): Promise<WebchatTotals> {
  assertFilters(filters);
  await withoutJit(tx);
  const [counts] = await tx.$queryRaw<{ sessions: number; chats: number; leads: number }[]>(Prisma.sql`
    WITH ${scopeCte(accountId, range, filters)} SELECT ${Prisma.raw(COUNTS)} FROM scope`);
  const conversations = Prisma.sql`AND m.conversation_id IN (SELECT c.id FROM conversations c
    WHERE c.account_id=${accountId}::uuid AND c.channel='webchat'
      ${filters.widgetId ? Prisma.sql`AND c.web_widget_id=${filters.widgetId}::uuid` : Prisma.empty}
      AND ${Prisma.raw(channelAccessSql('c'))})`;
  const [reply] = await tx.$queryRaw<{ median: number | null; answered: number; unanswered: number }[]>(Prisma.sql`
    WITH ${firstRepliesSql(accountId, fromSql(range), toSql(range), conversations)}
    SELECT ${medianSecondsSql()} AS median, count(secs)::int AS answered, (count(*) - count(secs))::int AS unanswered
    FROM first_replies`);
  const { sessions, chats, leads } = counts ?? { sessions: 0, chats: 0, leads: 0 };
  return {
    sessions, chats, leads, leadRate: leadRate(leads, sessions),
    firstReplyMedianSeconds: reply?.median ?? null, firstReplyAnswered: reply?.answered ?? 0, firstReplyUnanswered: reply?.unanswered ?? 0,
  };
}

type Breakdowns = Record<'series' | 'countries' | 'devices' | 'browsers' | 'sources' | 'pages', WebchatRow[] | null>;

/** The busiest values of one scope column. */
const topOf = (column: 'country' | 'device' | 'browser' | 'source' | 'page') => Prisma.raw(`(SELECT json_agg(x ORDER BY x.sessions DESC, x.key) FROM (
  SELECT ${column} AS key, ${COUNTS} FROM scope GROUP BY ${column} ORDER BY count(*) DESC, ${column} LIMIT ${WEBCHAT_TOP}) x)`);

/** The first local day whose visits have not started to be deleted. */
export function completeFromDay(timezone: string, now: Date): string {
  return addDays(localDay(new Date(now.getTime() - WEBCHAT_ORPHAN_DAYS * 86_400_000), timezone), 1);
}

export async function webchatReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange, previous: AnalyticsRange,
  filters: WebchatFilters = {}, now: Date = new Date()): Promise<WebchatReport> {
  assertFilters(filters);
  if (range.bucket !== 'day' && range.bucket !== 'week') throw new AnalyticsInputError('Invalid bucket');
  const complete = completeFromDay(range.timezone, now);
  const totals = await webchatTotals(tx, accountId, range, filters);
  const prev = previous.startDay < complete ? null : await webchatTotals(tx, accountId, previous, filters);
  const rows = await tx.$queryRaw<{ data: Breakdowns }[]>(Prisma.sql`
    WITH ${scopeCte(accountId, range, filters)}
    SELECT json_build_object(
      'series', (SELECT json_agg(x) FROM (
        SELECT to_char(date_trunc(${range.bucket}::text, local), 'YYYY-MM-DD') AS key, ${Prisma.raw(COUNTS)} FROM scope GROUP BY 1) x),
      'countries', ${topOf('country')}, 'devices', ${topOf('device')}, 'browsers', ${topOf('browser')},
      'sources', ${topOf('source')}, 'pages', ${topOf('page')}
    ) AS data`);
  const data = rows[0]?.data;
  const byKey = new Map((data?.series ?? []).map((r) => [r.key, r]));
  return {
    totals,
    previous: prev,
    series: bucketKeys(range).map((key) => byKey.get(key) ?? { key, sessions: 0, chats: 0, leads: 0 }),
    countries: data?.countries ?? [],
    devices: data?.devices ?? [],
    browsers: data?.browsers ?? [],
    sources: (data?.sources ?? []).map((r) => ({ ...r, kind: sourceKind(r.key) })),
    pages: data?.pages ?? [],
    completeFromDay: complete,
  };
}

/** The report as CSV (BOM, CRLF). Page addresses and utm_source are typed by visitors: every cell goes through csvCell. */
export function webchatReportCsv(report: WebchatReport): string {
  const t = report.totals;
  const lines: unknown[][] = [['section', 'key', 'sessions', 'chats', 'leads', 'value'],
    ['total', '', t.sessions, t.chats, t.leads, '']];
  const section = (name: string, rows: WebchatRow[], blank = 'unknown') => {
    for (const r of rows) lines.push([name, r.key || blank, r.sessions, r.chats, r.leads, '']);
  };
  section('day', report.series);
  section('country', report.countries);
  section('device', report.devices);
  section('browser', report.browsers);
  section('source', report.sources, 'direct');
  section('page', report.pages);
  for (const [key, value] of [['median_seconds', t.firstReplyMedianSeconds], ['answered', t.firstReplyAnswered],
    ['unanswered', t.firstReplyUnanswered]]) lines.push(['first_reply', key, '', '', '', value]);
  return `\uFEFF${lines.map((line) => line.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** Whether the Overview shows the website chat card: switch on, plan feature, and a widget was ever made. */
export async function webchatReportAvailable(tx: TenantTransaction, accountId: string): Promise<boolean> {
  if (!webchatEnabled() || !(await getEntitlements(tx, accountId)).features.web_chat) return false;
  const [row] = await tx.$queryRaw<{ found: boolean }[]>(Prisma.sql`
    SELECT EXISTS (SELECT 1 FROM web_widgets WHERE account_id=${accountId}::uuid) AS found`);
  return row?.found === true;
}
