/**
 * Meta's answers about a maximum price (backlog 95). A business can set one on a marketing template in Meta's own tool;
 * such a template goes out only on Meta's marketing route (lib/whatsapp/marketing-route).
 *
 * CAMPAIGN_PRICE_REFUSALS_ENABLED (worker): exactly "true". Off: every answer below fails one person, as before, and
 * "Retry failed" tries them again. Rows and pauses written while it was on stay as they are.
 *
 *   131061  the template reached the normal route. Nobody on that route can get it, so the campaign pauses and the person
 *           stays unsent. Only when phone numbers of this campaign take the marketing route now is it about one person:
 *           one without a phone number (always the normal route) fails and the rest go on. A phone number can still get it there,
 *           because Meta itself falls back to the normal route for an account it does not count as onboarded: the first one
 *           fails, a second one in a row pauses the campaign. "Retry failed" can take both, once the price is removed.
 *   131062  about this person, who has no phone number: failed, also open for "Retry failed".
 *   131065, 131066  about this person (country, price or quality): failed for good.
 *
 * Only a definite refusal gets here: an unclear send (a 5xx or a timeout, whatever code it carries) goes to "Needs review".
 * Codes checked in Meta's documentation on 26 December 2026. It shows 131062 and 131066 as answers to the request, and does
 * not say it for 131061 and 131065, nor whether any also comes later as a status, so both ways are handled (broadcast-core, ingest).
 */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { personNumberSql } from './several-numbers';
import { shouldUseMarketingRoute, marketingApiEnabled } from '@/lib/whatsapp/marketing-route';
import { MAX_PRICE_ROUTE_CODE, PRICE_NO_PHONE_CODE, PRICE_ROUTE_CODE, priceRefusalMessage } from '@/lib/whatsapp/send-refusal-codes';
import { pickTemplateRow } from '@/lib/whatsapp/template-body';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';

export function campaignPriceRefusalsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_PRICE_REFUSALS_ENABLED === 'true';
}

export interface PriceRefusal {
  /** Everyone else would be refused too: the campaign pauses. */
  pause: boolean;
  /** What a failed person is stored with: Meta's code as a negative number (send-refusal-codes), and its reason. */
  code: number;
  message: string;
}

/** What a price answer means for a campaign, or null for any other code. */
export function priceRefusal(code: number | null | undefined, ctx: {
  /** Sent to a business-scoped user ID. */
  noPhone: boolean;
  /** Phone numbers of this campaign take the marketing route now; false when that is not known. */
  routeOpen: boolean;
  /** Another phone number was refused the same way and nobody was reached since. */
  refusedBefore: boolean;
}): PriceRefusal | null {
  const as = (stored: number, pause = false) => ({ pause, code: stored, message: priceRefusalMessage(stored)! });
  if (code === MAX_PRICE_ROUTE_CODE) {
    if (!ctx.routeOpen) return as(PRICE_ROUTE_CODE, true);
    return ctx.noPhone ? as(PRICE_NO_PHONE_CODE) : as(PRICE_ROUTE_CODE, ctx.refusedBefore);
  }
  return code && priceRefusalMessage(-code) ? as(-code) : null;
}

/**
 * Whether the last person of this campaign (same A/B version) refused with 131061 stands with nobody reached after them and no
 * Resume since. Read from the database, so it also holds across passes: an API campaign may add one person per request.
 * `late`: the answers come as statuses, so only a delivery shows that someone was reached; else Meta accepting a message does.
 * `before`: the start of a pass with several messages under way (backlog 81). What it sent itself, it knows in the right order.
 * Of an earlier pass, someone also counts as reached after the refused person when they come later in the campaign and were
 * accepted after that person's send had started: the refusal may have been answered last.
 */
export async function priceRefusedBefore(tx: TenantTransaction, accountId: string, ref: { broadcastId: string; recipientId: string; late: boolean; before?: Date }): Promise<boolean> {
  const key = `${accountId}:broadcast:${ref.broadcastId}:`;
  const reached = ref.late ? ['delivered', 'read', 'replied'] : ['sent', 'delivered', 'read', 'replied'];
  const [row] = await tx.$queryRaw<{ before: boolean }[]>`
    WITH refused AS MATERIALIZED (
      -- The newest 100 are enough: people are sent to in this order. A miss only means no pause yet.
      -- The key range is worked out here (broadcastIntentKey; ';' follows ':'): under row-level security PostgreSQL searches the
      -- index only for a plain column, and otherwise reads all send intents for every person.
      SELECT o.id, o.variant_id, ${personNumberSql} AS number, b.whatsapp_config_id AS main, o.whatsapp_message_id, o.sent_at, ${ref.before ? Prisma.sql`o.created_at,` : Prisma.empty} ${key}::text || o.id::text || ':' AS lo, ${key}::text || o.id::text || ';' AS hi FROM broadcast_recipients r
      JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      JOIN broadcast_recipients o ON o.account_id=r.account_id AND o.broadcast_id=r.broadcast_id AND o.variant_id IS NOT DISTINCT FROM r.variant_id
        -- Each number has its own route (backlog 74), so one that is accepted says nothing about another.
        AND COALESCE(o.whatsapp_config_id, b.whatsapp_config_id) IS NOT DISTINCT FROM ${personNumberSql}
        AND o.id<>r.id AND o.status='failed' AND o.error_code=${PRICE_ROUTE_CODE}::int
      WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${ref.broadcastId}::uuid AND r.id=${ref.recipientId}::uuid
      ORDER BY o.created_at DESC, o.id DESC LIMIT 100
    ), last AS MATERIALIZED (
      -- Accepted and refused later: when it was sent. Refused at once: its last send intent.
      SELECT o.variant_id, o.number, o.main, CASE WHEN o.whatsapp_message_id IS NOT NULL THEN o.sent_at ELSE (
        SELECT i.updated_at FROM outbound_intents i WHERE i.account_id=${accountId}::uuid AND i.status='failed'
          AND i.idempotency_key ~>=~ o.lo AND i.idempotency_key ~<~ o.hi
        ORDER BY i.idempotency_key USING ~>~ LIMIT 1) END AS at
        ${ref.before ? Prisma.sql`, o.created_at, o.id, (SELECT i.created_at FROM outbound_intents i WHERE i.account_id=${accountId}::uuid AND i.status='failed'
          AND i.idempotency_key ~>=~ o.lo AND i.idempotency_key ~<~ o.hi ORDER BY i.idempotency_key USING ~>~ LIMIT 1) AS started` : Prisma.empty}
      FROM refused o ORDER BY at DESC NULLS LAST LIMIT 1
    )
    SELECT EXISTS(SELECT 1 FROM last WHERE last.at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM broadcast_recipients d WHERE d.account_id=${accountId}::uuid AND d.broadcast_id=${ref.broadcastId}::uuid
        AND d.variant_id IS NOT DISTINCT FROM last.variant_id AND COALESCE(d.whatsapp_config_id, last.main) IS NOT DISTINCT FROM last.number AND d.status = ANY(${reached}::text[])
        AND ${ref.before ? Prisma.sql`d.sent_at < ${ref.before} AND (d.sent_at > last.at OR (d.sent_at > last.started AND (d.created_at, d.id) > (last.created_at, last.id)))`
    : Prisma.sql`d.sent_at > last.at`})
      AND NOT EXISTS(SELECT 1 FROM audit_logs a WHERE a.account_id=${accountId}::uuid AND a.created_at > last.at
        AND a.action='campaigns.resumed' AND a.resource_id=${ref.broadcastId})) AS before`;
  return row?.before === true;
}

/**
 * With several messages under way someone before the refused person can be accepted after the refusal. Once they are saved, this
 * puts the refusal behind them (a trigger sets updated_at), as if everyone had been sent to one by one.
 */
export async function refusedLast(tx: TenantTransaction, accountId: string, intentKey: string): Promise<void> {
  await tx.$executeRaw`UPDATE outbound_intents SET updated_at=now() WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey}`} AND status='failed'`;
}

/** The same for an answer that came later as a failed status. Null for another code, a normal chat message or the switch off. */
export async function latePriceRefusal(tx: TenantTransaction, accountId: string, messageId: string, code: number | undefined): Promise<PriceRefusal | null> {
  if (!campaignPriceRefusalsEnabled()) return null;
  // About this person whatever the campaign does.
  if (code !== MAX_PRICE_ROUTE_CODE) return priceRefusal(code, { noPhone: false, routeOpen: false, refusedBefore: false });
  const [row] = await tx.$queryRaw<{
    id: string; broadcast_id: string; phone: string | null; wa_user_id: string | null; template_name: string; template_language: string | null;
    enabled: boolean | null; sharing: boolean | null; status: string | null; refused_at: Date | null; resumed_since: boolean;
  }[]>`
    SELECT r.id::text AS id, r.broadcast_id::text AS broadcast_id, c.phone, c.wa_user_id, COALESCE(v.template_name,b.template_name) AS template_name,
      CASE WHEN v.id IS NULL THEN b.template_language ELSE v.template_language END AS template_language,
      w.marketing_api_enabled AS enabled, w.marketing_activity_sharing AS sharing, w.marketing_api_status AS status, w.marketing_api_refused_at AS refused_at,
      EXISTS(SELECT 1 FROM audit_logs a WHERE a.account_id=r.account_id AND a.created_at > r.sent_at
        AND a.action='campaigns.resumed' AND a.resource_id=r.broadcast_id::text) AS resumed_since
    FROM broadcast_recipients r
    JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    LEFT JOIN broadcast_variants v ON v.account_id=r.account_id AND v.id=r.variant_id
    LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
    LEFT JOIN whatsapp_config w ON w.account_id=b.account_id AND (w.id=${personNumberSql} OR (${personNumberSql} IS NULL AND w.is_default))
    WHERE r.account_id=${accountId}::uuid AND r.whatsapp_message_id=${messageId} LIMIT 1`;
  if (!row) return null;
  const templates = await tx.$queryRaw<{ language: string | null; category: string }[]>`
    SELECT language, category FROM message_templates WHERE account_id=${accountId}::uuid AND name=${row.template_name}`;
  const noPhone = resolveContactSendTarget(row)?.isPhone === false;
  const routeOpen = shouldUseMarketingRoute({
    switchOn: marketingApiEnabled(), category: pickTemplateRow(templates, row.template_language)?.category, recipient: '', now: new Date(),
    number: row.enabled === null ? null : { enabled: row.enabled, activitySharing: row.sharing === true, status: row.status, refusedAt: row.refused_at },
  });
  const refusal = priceRefusal(code, { noPhone, routeOpen,
    refusedBefore: routeOpen && !noPhone && await priceRefusedBefore(tx, accountId, { broadcastId: row.broadcast_id, recipientId: row.id, late: true }) });
  // Sent before someone pressed Resume: it says nothing about the messages after it, so it does not pause the campaign again.
  return refusal && { ...refusal, pause: refusal.pause && !row.resumed_since };
}
