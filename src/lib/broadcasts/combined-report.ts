// The combined campaign report (v1.3-p, behind CAMPAIGN_FAILURE_TAG_ENABLED): up to 20 WhatsApp campaigns, or the
// newest 20 of one template (every language), added together: totals, rates, unique contacts, failures grouped by
// the failure catalogue, and one row per campaign.
//
// Runs in the caller's tenant transaction (RLS) with explicit account filters too, so an id of another workspace
// matches nothing; a limited agent or viewer sees only campaigns of the numbers they are granted. Counts, machine
// ids and campaign names only: never Meta's error text, message content or phone numbers.
// "Replied" is the recipient row's own status, so it matches the campaign page.

import { Prisma } from '@prisma/client';

import { WHATSAPP_CAMPAIGN_ACCESS_SQL } from '@/lib/analytics/failures';
import { AnalyticsInputError } from '@/lib/analytics/queries';
import { csvCell } from '@/lib/audience/csv-cell';
import type { TenantTransaction } from '@/lib/db/tenant';
import { failureReasonFor, type FailureGroup, type FailureReasonId, type FailureRetry } from '@/lib/whatsapp/failure-reasons';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';

/** Campaigns one report adds together. */
export const COMBINED_CAMPAIGNS_MAX = 20;
const TEMPLATE_NAME_MAX = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CombinedScope = { ids: string[] } | { template: string };

const COUNTS = ['recipients', 'sent', 'delivered', 'read', 'replied', 'clicked', 'failed'] as const;
export type CombinedCounts = Record<(typeof COUNTS)[number], number>;

export interface CombinedCampaign extends CombinedCounts {
  id: string;
  name: string;
  templateName: string;
}

export interface CombinedReason {
  /** Meta's error code; null when none was recorded, or for our own skips (negative codes). */
  code: number | null;
  reason: FailureReasonId;
  group: FailureGroup;
  retry: FailureRetry;
  count: number;
}

/** Shares between 0 and 1; null when there is nothing to divide by. */
export interface CombinedRates {
  delivered: number | null;
  read: number | null;
  replied: number | null;
  clicked: number | null;
  failed: number | null;
}

export interface CombinedUnique {
  contacts: number;
  delivered: number;
  /** Failed at least once and delivered in none of these campaigns. */
  failed: number;
}

export interface CombinedReport {
  totals: CombinedCounts;
  rates: CombinedRates;
  unique: CombinedUnique;
  reasons: CombinedReason[];
  campaigns: CombinedCampaign[];
  /** The template has more campaigns than the report adds together (the newest are used). */
  truncated: boolean;
}

/** Exactly one of `ids` (1 to 20 campaign ids, comma separated) or `template` (a template name). */
export function parseCombinedScope(params: URLSearchParams): CombinedScope {
  const ids = params.get('ids');
  const template = params.get('template');
  if ((ids === null) === (template === null)) throw new AnalyticsInputError('Name campaigns or a template');
  if (template !== null) {
    if (!template.trim() || template.length > TEMPLATE_NAME_MAX) throw new AnalyticsInputError('Invalid template');
    return { template };
  }
  // Bounded before it is split: 36 characters and a comma per id, one id over the limit at most.
  if (ids!.length > (COMBINED_CAMPAIGNS_MAX + 1) * 37) throw new AnalyticsInputError('Too many campaigns');
  const list = ids!.split(',');
  if (list.some((id) => !UUID.test(id))) throw new AnalyticsInputError('Invalid campaign');
  const unique = [...new Set(list.map((id) => id.toLowerCase()))];
  if (unique.length > COMBINED_CAMPAIGNS_MAX) throw new AnalyticsInputError('Too many campaigns');
  return { ids: unique };
}

/** Delivered, read, replied and clicked of the messages sent; failed of the recipients. */
export function combinedRates(totals: CombinedCounts): CombinedRates {
  const share = (n: number, base: number) => (base > 0 ? n / base : null);
  return {
    delivered: share(totals.delivered, totals.sent),
    read: share(totals.read, totals.sent),
    replied: share(totals.replied, totals.sent),
    clicked: share(totals.clicked, totals.sent),
    failed: share(totals.failed, totals.recipients),
  };
}

export async function combinedReport(tx: TenantTransaction, accountId: string, scope: CombinedScope): Promise<CombinedReport> {
  const match = 'ids' in scope
    ? Prisma.sql`b.id = ANY(${scope.ids}::uuid[])`
    : Prisma.sql`b.template_name = ${scope.template}`;
  // One more than the limit tells whether a template has more campaigns.
  const found = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT b.id::text AS id FROM broadcasts b
    WHERE b.account_id=${accountId}::uuid AND b.channel='whatsapp' AND b.status<>'draft' AND ${match}
      AND ${Prisma.raw(WHATSAPP_CAMPAIGN_ACCESS_SQL)}
    ORDER BY b.created_at DESC, b.id LIMIT ${COMBINED_CAMPAIGNS_MAX + 1}`);
  const ids = found.slice(0, COMBINED_CAMPAIGNS_MAX).map((row) => row.id);
  const truncated = found.length > COMBINED_CAMPAIGNS_MAX;
  if (!ids.length) return buildCombined([], [], { contacts: 0, delivered: 0, failed: 0 }, false);

  const delivered = Prisma.sql`(r.delivered_at IS NOT NULL OR r.status IN ('delivered','read','replied'))`;
  const recipients = Prisma.sql`r.account_id=${accountId}::uuid AND r.broadcast_id = ANY(${ids}::uuid[])`;
  const campaigns = await tx.$queryRaw<CombinedCampaign[]>(Prisma.sql`
    SELECT b.id::text AS id, b.name, b.template_name AS "templateName", count(r.id)::int AS recipients,
      count(*) FILTER (WHERE r.sent_at IS NOT NULL OR r.status IN ('sent','delivered','read','replied'))::int AS sent,
      count(*) FILTER (WHERE ${delivered})::int AS delivered,
      count(*) FILTER (WHERE r.read_at IS NOT NULL OR r.status IN ('read','replied'))::int AS read,
      count(*) FILTER (WHERE r.replied_at IS NOT NULL OR r.status='replied')::int AS replied,
      count(*) FILTER (WHERE r.clicked_at IS NOT NULL)::int AS clicked,
      count(*) FILTER (WHERE r.status='failed')::int AS failed
    FROM broadcasts b LEFT JOIN broadcast_recipients r ON r.account_id=b.account_id AND r.broadcast_id=b.id
    WHERE b.account_id=${accountId}::uuid AND b.id = ANY(${ids}::uuid[])
    GROUP BY b.id, b.name, b.template_name, b.created_at ORDER BY b.created_at DESC, b.id`);
  const reasons = await tx.$queryRaw<{ code: number | null; uncertain: boolean; count: number }[]>(Prisma.sql`
    SELECT r.error_code AS code,
      (r.outcome_uncertain_at IS NOT NULL OR r.error_message IS NOT DISTINCT FROM ${UNCERTAIN_SEND_MESSAGE}) AS uncertain,
      count(*)::int AS count
    FROM broadcast_recipients r WHERE ${recipients} AND r.status='failed' GROUP BY 1, 2`);
  const [unique] = await tx.$queryRaw<CombinedUnique[]>(Prisma.sql`
    SELECT count(*)::int AS contacts, count(*) FILTER (WHERE delivered)::int AS delivered,
      count(*) FILTER (WHERE failed AND NOT delivered)::int AS failed
    FROM (SELECT bool_or(${delivered}) AS delivered, bool_or(r.status='failed') AS failed
      FROM broadcast_recipients r WHERE ${recipients} AND r.contact_id IS NOT NULL GROUP BY r.contact_id) c`);
  return buildCombined(campaigns, reasons, unique, truncated);
}

/** Pure: the report from the query rows. Reasons merge by code and catalogue reason, most first. */
export function buildCombined(campaigns: CombinedCampaign[], reasonRows: { code: number | null; uncertain: boolean; count: number }[],
  unique: CombinedUnique, truncated: boolean): CombinedReport {
  const totals = Object.fromEntries(COUNTS.map((key) => [key, campaigns.reduce((n, c) => n + c[key], 0)])) as CombinedCounts;
  const merged = new Map<string, CombinedReason>();
  for (const { code: raw, uncertain, count } of reasonRows) {
    const reason = failureReasonFor(raw, { uncertain });
    // Our own skips (send-refusal-codes) have a reason but no Meta code, as in the failures report.
    const code = raw !== null && raw < 0 ? null : raw;
    const key = `${code ?? ''}|${reason.id}`;
    const entry = merged.get(key) ?? { code, reason: reason.id, group: reason.group, retry: reason.retry, count: 0 };
    entry.count += count;
    merged.set(key, entry);
  }
  const reasons = [...merged.values()].sort((a, b) => b.count - a.count
    || (a.code ?? Number.MAX_SAFE_INTEGER) - (b.code ?? Number.MAX_SAFE_INTEGER) || a.reason.localeCompare(b.reason));
  return { totals, rates: combinedRates(totals), unique, reasons, campaigns, truncated };
}

/** One table (BOM, CRLF); `row` says what a line is: campaign, total, unique (contacts) or reason. */
export function combinedReportCsv(report: CombinedReport): string {
  const counts = (c: CombinedCounts) => COUNTS.map((key) => c[key]);
  const { unique } = report;
  const lines: (string | number)[][] = [
    ['row', 'campaign_id', 'campaign', 'template', ...COUNTS, 'code', 'reason', 'group', 'retry'],
    ...report.campaigns.map((c) => ['campaign', c.id, c.name, c.templateName, ...counts(c), '', '', '', '']),
    ['total', '', '', '', ...counts(report.totals), '', '', '', ''],
    ['unique', '', '', '', unique.contacts, '', unique.delivered, '', '', '', unique.failed, '', '', '', ''],
    ...report.reasons.map((r) => ['reason', '', '', '', '', '', '', '', '', '', r.count, r.code ?? '', r.reason, r.group, r.retry]),
  ];
  return `\uFEFF${lines.map((line) => line.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
