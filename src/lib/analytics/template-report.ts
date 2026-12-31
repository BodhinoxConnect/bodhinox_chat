// Where one to five templates were sent from, what was not delivered and why, and a cost estimate (backlog 327, behind
// TEMPLATE_REPORTS_ENABLED).
//
// - Sent: the same rows as templateDaily (queries.ts), each under one source, so the sources add up to Sent.
// - Refused: campaign recipients Meta answered with an error code and never accepted, on the day the campaign started (a refusal has
//   no time of its own). They are beside Sent. People our own rules skipped and sends with an unclear result are not in it. A refused
//   message outside campaigns leaves no row anywhere, so it cannot be counted.
// - Failed: accepted by Meta and failed later, a part of Sent.
// - A failed message that "Retry failed" sent again and Meta then refused is both: the reason of Failed is read from the failed message
//   in the chat, and the person's code, when it is another one of Meta, counts as Refused. The same code twice cannot be told from a
//   retry that never went out (the row keeps its code then), so it counts as Failed only.
// - Cost: messages Meta reported as charged, at today's list price (rate_cards) of the customer's country. A message without a price or
//   without a report is counted beside the amount, never as zero; amounts of two currencies are never added.
// A member limited to some channels gets the figures of those channels only. Counts, codes and template names only.
import { Prisma } from '@prisma/client';

import { AuthError } from '@/lib/auth/errors';
import type { TenantTransaction } from '@/lib/db/tenant';
import { memberChannelListedSql, SESSION_ROLE_SQL, SESSION_USER_SQL } from '@/lib/inbox/inbox-scope';
import { MESSAGE_SOURCE_SQL } from '@/lib/reports/message-log';
import { failureReasonFor, type FailureReasonId } from '@/lib/whatsapp/failure-reasons';
import {
  HELD_BUSINESS_DROPPED_CODE, HELD_TEMPLATE_DROPPED_CODE, PRICE_COUNTRY_CODE, PRICE_NO_PHONE_CODE, PRICE_NOT_DELIVERED_CODE, PRICE_ROUTE_CODE, UNCERTAIN_SEND_MESSAGE,
} from '@/lib/whatsapp/send-refusal-codes';
import { pickCurrency, prefixesToCountries } from './campaign-cost';
import type { MessageKind } from './inbox-reports';
import { AnalyticsInputError, templateSendsCte, withoutJit } from './queries';
import { AnalyticsRangeError, type AnalyticsRange } from './range';
import { listRateCards, type RateCard } from './rate-card';
import { campaignUsableSql } from './usable-channels';

/** The template of the window and up to four beside it. */
export const TEMPLATES_COMPARED = 5;
/** Several templates over a longer range can run into the statement limit; one template takes the full range. */
export const COMPARED_DAYS = 90;
const CHOICE_LIMIT = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Meta's own answers that are stored with a negative code; every other negative code is a skip of ours. */
const META_NEGATIVE_CODES = [PRICE_ROUTE_CODE, PRICE_NO_PHONE_CODE, PRICE_COUNTRY_CODE, PRICE_NOT_DELIVERED_CODE,
  HELD_TEMPLATE_DROPPED_CODE, HELD_BUSINESS_DROPPED_CODE];
/** Always listed, also with zero: stopped by Meta's limit (131049), and the customer turned marketing off (131050). */
const FIXED_REASONS: readonly FailureReasonId[] = ['marketing_limit', 'marketing_opt_out'];
/** Meta's lighter marketing category has no list price of its own. */
const LIST_CATEGORY: Record<string, string> = { marketing_lite: 'marketing' };

export interface TemplateCost {
  /** One amount per currency, in its minor unit; empty when no charged message has a list price. */
  amounts: { currency: string; minor: number }[];
  /** Messages Meta charged for. */
  charged: number;
  free: number;
  /** Charged messages without a list price: missing in `amounts`. */
  unpriced: number;
  /** Delivered messages Meta sent no price report for. */
  unreported: number;
}

export interface TemplateFigures {
  id: string;
  name: string;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  clicked: number;
  /** A part of `sent`. */
  failed: number;
  /** Beside `sent`. */
  refused: number;
  /** Adds up to `sent`, most first. */
  sources: { source: MessageKind; sent: number }[];
  /** Add up to `refused` and to `failed`. */
  reasons: { reason: FailureReasonId; refused: number; failed: number }[];
  /** Only for owners and admins. */
  cost?: TemplateCost;
}

export interface TemplateReport {
  /** The member may use some channels only, and the figures are those of these channels. */
  limited: boolean;
  /** The template asked for first, then those beside it. */
  templates: TemplateFigures[];
  /** The other templates of the workspace, to compare with. */
  choices: { id: string; name: string }[];
  /** There are more templates than `choices` lists. */
  more: boolean;
}

export interface TemplateReportRow {
  part: 'source' | 'reason' | 'cost' | 'refused';
  name: string;
  source: MessageKind | null;
  code: number | null;
  uncertain: boolean | null;
  billable: boolean | null;
  category: string | null;
  prefix: string | null;
  n: number;
  delivered: number;
  read: number;
  replied: number;
  clicked: number;
}

export async function templateReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange,
  choice: { templateId: string | null; withIds: string | null }, withCost: boolean): Promise<TemplateReport> {
  const ids = [choice.templateId ?? '', ...(choice.withIds ? choice.withIds.split(',') : [])].map((id) => id.toLowerCase());
  if (ids.length > TEMPLATES_COMPARED || !ids.every((id) => UUID.test(id))) throw new AnalyticsInputError('Invalid template');
  const acc = Prisma.sql`${accountId}::uuid`;

  const found = await tx.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`SELECT id::text AS id, name FROM message_templates
    WHERE account_id=${acc} AND id = ANY(${ids}::uuid[])`);
  if (!found.some((t) => t.id === ids[0])) throw new AuthError('Template unavailable', 404, 'not_found');
  // A template counts by its name, across its languages; one deleted meanwhile is left out.
  const templates = ids.flatMap((id) => found.find((t) => t.id === id) ?? [])
    .filter((t, i, all) => all.findIndex((other) => other.name === t.name) === i);
  if (templates.length > 1 && range.days > COMPARED_DAYS)
    throw new AnalyticsRangeError('Range too long to compare templates', 'range_too_long', { days: COMPARED_DAYS });
  const names = templates.map((t) => t.name);
  const choices = await tx.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`SELECT DISTINCT ON (name) id::text AS id, name FROM message_templates
    WHERE account_id=${acc} AND name <> ${names[0]} AND (archived_at IS NULL OR name = ANY(${names}::text[]))
    ORDER BY name, (id = ANY(${ids}::uuid[])) DESC, id LIMIT ${CHOICE_LIMIT + 1}`);

  const [{ limited }] = await tx.$queryRaw<{ limited: boolean }[]>(Prisma.sql`SELECT ${Prisma.raw(SESSION_ROLE_SQL)} IN ('agent','viewer')
    AND EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=${acc} AND s.user_id=${Prisma.raw(SESSION_USER_SQL)}) AS limited`);
  const campaigns = Prisma.sql`(SELECT id FROM broadcasts WHERE account_id=${acc} AND ${campaignUsableSql(accountId)})`;

  await withoutJit(tx);
  const from = Prisma.sql`${range.from.toISOString()}::timestamptz`, to = Prisma.sql`${range.to.toISOString()}::timestamptz`;
  // `m` is the message in the chat: its own row, or the one a campaign wrote for the recipient. Meta's price report is on it. The
  // person's number is read through the chat's own contact: found by a computed id, every send scanned all contacts (8 s, load test).
  const message = Prisma.sql`SELECT p.conversation_id, p.sender_type, p.sender_id, p.ai_generated, p.coexistence_origin, p.interactive_payload,
    p.pricing_billable, p.pricing_type, p.pricing_category FROM messages p WHERE p.account_id=${acc}`;
  // The failed message a retried person stands for in templateSendsCte: the newest of the campaign in their chats that is no other person's. The
  // channel is named for its index: without it every retried person scanned all chats.
  const failedMessage = (contact: Prisma.Sql, broadcast: Prisma.Sql) => Prisma.sql`SELECT n.error_code AS code, true AS found
    FROM conversations o JOIN messages n ON n.account_id=o.account_id AND n.conversation_id=o.id
    WHERE o.account_id=${acc} AND o.contact_id=${contact} AND o.channel='whatsapp' AND n.status='failed' AND n.interactive_payload->>'broadcast_id'=${broadcast}::text
      AND NOT EXISTS (SELECT 1 FROM broadcast_recipients w WHERE w.account_id=${acc} AND w.whatsapp_message_id=n.message_id)`;
  const sent = await tx.$queryRaw<TemplateReportRow[]>(Prisma.sql`
    WITH ${templateSendsCte(accountId, range, names)}, x AS (
      SELECT s.template_name AS name, s.delivered, s.read, s.replied, s.clicked, s.failed,
        -- A price answer or a dropped held message is stored with Meta's code in the chat and with its negative on the person (send-refusal-codes).
        CASE WHEN f.found AND abs(f.code) IS DISTINCT FROM abs(s.code) THEN f.code
          WHEN s.broadcast_id IS NOT NULL AND s.code < 0 AND s.code <> ALL(${META_NEGATIVE_CODES}::int[]) THEN NULL ELSE s.code END AS code,
        s.uncertain AND f.found IS NULL AS uncertain,
        CASE WHEN s.broadcast_id IS NOT NULL THEN 'campaign'
          WHEN s.mid IN (SELECT q.channel_message_id FROM sequence_message_sends q WHERE q.account_id=${acc} AND q.status='sent'
            AND q.channel_message_id IS NOT NULL AND q.updated_at >= ${from}) THEN 'sequence'
          ELSE ${Prisma.raw(MESSAGE_SOURCE_SQL)} END AS source,
        COALESCE(m.pricing_billable, CASE WHEN m.pricing_type='regular' THEN true WHEN m.pricing_type LIKE 'free\\_%' THEN false END) AS billable,
        m.pricing_category AS category, m.conversation_id
      FROM sends s LEFT JOIN LATERAL (${message} AND p.id=s.message_id
        UNION ALL ${message} AND s.message_id IS NULL AND p.message_id=s.mid LIMIT 1) m ON true
        LEFT JOIN LATERAL (${failedMessage(Prisma.sql`s.contact_id`, Prisma.sql`s.broadcast_id`)}
          AND s.failed AND s.mid IS NULL AND s.broadcast_id IS NOT NULL ORDER BY n.created_at DESC, n.id DESC LIMIT 1) f ON true
      ${limited ? Prisma.sql`WHERE CASE WHEN s.message_id IS NULL THEN s.broadcast_id IN ${campaigns} ELSE EXISTS (SELECT 1 FROM conversations c
        WHERE c.account_id=${acc} AND c.id=m.conversation_id AND ${Prisma.raw(memberChannelListedSql('c'))}) END` : Prisma.empty}
    ), y AS (
      SELECT x.*, CASE WHEN x.billable THEN (SELECT CASE WHEN ct.phone_normalized ~ '^[0-9]{8,15}$' THEN left(ct.phone_normalized,4) ELSE '' END
        FROM conversations o JOIN contacts ct ON ct.account_id=o.account_id AND ct.id=o.contact_id WHERE o.account_id=${acc} AND o.id=x.conversation_id) END AS prefix FROM x
    )
    SELECT CASE WHEN GROUPING(source)=0 THEN 'source' WHEN GROUPING(uncertain)=0 THEN 'reason' ELSE 'cost' END AS part,
      name, source, code, uncertain, ${withCost ? Prisma.sql`billable, category, prefix` : Prisma.sql`NULL::boolean AS billable, NULL::text AS category, NULL::text AS prefix`},
      (CASE WHEN GROUPING(source)=1 AND GROUPING(uncertain)=0 THEN count(*) FILTER (WHERE failed) ELSE count(*) END)::int AS n,
      count(*) FILTER (WHERE delivered)::int AS delivered, count(*) FILTER (WHERE read)::int AS read,
      count(*) FILTER (WHERE replied)::int AS replied, count(*) FILTER (WHERE clicked)::int AS clicked
    FROM y GROUP BY GROUPING SETS ((name, source), (name, code, uncertain)${withCost ? Prisma.sql`, (name, billable, category, prefix)` : Prisma.empty})`);

  const refused = await tx.$queryRaw<TemplateReportRow[]>(Prisma.sql`
    SELECT 'refused' AS part, COALESCE(v.template_name, b.template_name) AS name, r.error_code AS code, false AS uncertain, count(*)::int AS n
    FROM broadcasts b JOIN broadcast_recipients r ON r.account_id=b.account_id AND r.broadcast_id=b.id AND r.status='failed'
      LEFT JOIN broadcast_variants v ON v.account_id=r.account_id AND v.broadcast_id=r.broadcast_id AND v.id=r.variant_id
    WHERE b.account_id=${acc} AND b.channel='whatsapp' AND COALESCE(b.started_at, b.created_at) >= ${from} AND COALESCE(b.started_at, b.created_at) < ${to}
      AND COALESCE(v.template_name, b.template_name) = ANY(${names}::text[])
      AND r.whatsapp_message_id IS NULL
      AND r.outcome_uncertain_at IS NULL AND r.error_message IS DISTINCT FROM ${UNCERTAIN_SEND_MESSAGE}
      AND (r.error_code >= 0 OR r.error_code = ANY(${META_NEGATIVE_CODES}::int[]))
      AND (r.sent_at IS NULL OR (SELECT abs(f.code) IS DISTINCT FROM abs(r.error_code)
        FROM (${failedMessage(Prisma.sql`r.contact_id`, Prisma.sql`r.broadcast_id`)} ORDER BY n.created_at DESC, n.id DESC LIMIT 1) f))
      ${limited ? Prisma.sql`AND b.id IN ${campaigns}` : Prisma.empty}
    GROUP BY 2, 3`);

  return { limited, choices: choices.slice(0, CHOICE_LIMIT), more: choices.length > CHOICE_LIMIT, templates: assembleTemplates(templates, [...sent, ...refused], withCost ? await listRateCards({}, tx) : null) };
}

/** Pure: the figures per template from the query's rows. `cards` null: the reader gets no cost. */
export function assembleTemplates(templates: readonly { id: string; name: string }[], rows: readonly TemplateReportRow[],
  cards: RateCard[] | null): TemplateFigures[] {
  return templates.map(({ id, name }) => {
    const of = (part: TemplateReportRow['part']) => rows.filter((r) => r.name === name && r.part === part);
    const sum = (list: readonly TemplateReportRow[], key: 'n' | 'delivered' | 'read' | 'replied' | 'clicked' = 'n') =>
      list.reduce((total, r) => total + Number(r[key]), 0);
    const sources = of('source'), failed = of('reason'), refused = of('refused');
    const reasons = new Map(FIXED_REASONS.map((reason) => [reason, { reason, refused: 0, failed: 0 }]));
    for (const row of [...failed, ...refused]) {
      if (!Number(row.n)) continue;
      const reason = failureReasonFor(row.code, { uncertain: row.uncertain === true }).id;
      const line = reasons.get(reason) ?? { reason, refused: 0, failed: 0 };
      line[row.part === 'refused' ? 'refused' : 'failed'] += Number(row.n);
      reasons.set(reason, line);
    }
    return {
      id, name,
      sent: sum(sources), delivered: sum(sources, 'delivered'), read: sum(sources, 'read'), replied: sum(sources, 'replied'), clicked: sum(sources, 'clicked'),
      failed: sum(failed), refused: sum(refused),
      sources: sources.map((r) => ({ source: r.source as MessageKind, sent: Number(r.n) }))
        .sort((a, b) => b.sent - a.sent || a.source.localeCompare(b.source)),
      reasons: [...reasons.values()].sort((a, b) => b.refused + b.failed - a.refused - a.failed || a.reason.localeCompare(b.reason)),
      ...(cards && { cost: costOf(of('cost'), cards) }),
    };
  });
}

function costOf(rows: readonly TemplateReportRow[], cards: readonly RateCard[]): TemplateCost {
  const amounts = new Map<string, number>();
  const cost: TemplateCost = { amounts: [], charged: 0, free: 0, unpriced: 0, unreported: 0 };
  for (const row of rows) {
    const n = Number(row.n);
    if (row.billable === null) cost.unreported += Number(row.delivered);
    else if (!row.billable) cost.free += n;
    else {
      cost.charged += n;
      const category = LIST_CATEGORY[row.category ?? ''] ?? row.category;
      const [country] = Object.keys(prefixesToCountries([{ prefix: row.prefix ?? '', n }]));
      const prices = cards.filter((card) => card.category === category && card.countryCode === country);
      // A country with prices in several currencies is priced in one of them, as for a campaign.
      const { currency } = pickCurrency(prices);
      const price = prices.find((card) => card.currency === currency);
      if (price) amounts.set(price.currency, (amounts.get(price.currency) ?? 0) + price.priceMinor * n);
      else cost.unpriced += n;
    }
  }
  cost.amounts = [...amounts].map(([currency, minor]) => ({ currency, minor: Math.round(minor * 1e4) / 1e4 }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
  return cost;
}
