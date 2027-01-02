/**
 * Win-back messages (v1.4-j), behind WINBACK_REMINDERS_ENABLED and RFM_SEGMENTS_ENABLED: one marketing template to a buyer whose
 * last paid order is N days old, with an optional single-use code.
 *
 * commerce.winback_scan runs once per workspace and local day between 10:00 and 20:00. It finds, through contact_purchase_stats
 * (v1.4-i), the buyers who passed N days within the last 7, so turning the feature on never messages the whole history, and
 * queues one commerce.winback job each. The job carries the order id only: the contact is read from the order, so a contact merged
 * in between is messaged once, as the kept one.
 *
 * Ledger: contact_nudges, kind 'winback', subject_key = the last order's id. One message per last order, and one per contact in
 * 90 days; none within a day of a reorder reminder or a recommended product (marketing-gap.ts). Every refusal is decided before dispatchOnce and recorded; an unclear outcome closes the row as outcome_unknown and is
 * never sent again by itself. Its send key order:<orderId>:winback puts it on the Needs review list with the order's contact; only
 * an admin's "Send again" there lets the job plan once more, with every check.
 * Logs carry ids and codes only: no discount code, name or phone number.
 */
import { localDay, workspaceZoneOf } from '@/lib/analytics/range';
import { localParts } from '@/lib/appointments/time';
import { isSuspended } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { externalOrdersEnabled, isExternalOrderSource } from '@/lib/integrations/external-orders';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError, usableNumberWhere } from '@/lib/whatsapp/numbers';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import type { NudgeStatus } from './browse-reminder-config';
import { dispatchCartMessage, outcomeTx, pickConversation, rejectedByProvider, stopReason, type CartSend, type ContactRow } from './cart-followup-jobs';
import { chatBeingDeleted } from '@/lib/inbox/chat-delete-guard';
import { contactMarketingRefusalTx, resolveBuyerConversation } from './contact-marketing-consent';
import { findCouponTx, issueAutoCouponTx } from './coupons';
import { loadTemplate, noticeTemplate, orderTemplateOutcome, worker } from './order-followup';
import { lockContactNudgesTx, recentNudgeTx, recentReorderTx } from './marketing-gap';
import { rfmReady } from './rfm';
import { rfmSegmentsEnabled } from './rfm-config';
import { shopBaseUrlTx } from './shop-base-url';
import { auditStoreChange, StoreError } from './store-settings';
import { WINBACK_LIMITS as LIMITS, winbackRemindersEnabled, type WinbackInput, type WinbackView } from './winback-config';

export const WINBACK_SCAN_JOB = 'commerce.winback_scan';
export const WINBACK_JOB = 'commerce.winback';
export const WINBACK_NUDGE_KIND = 'winback';
export const winbackIntentKey = (orderId: string) => `order:${orderId}:winback`;

const INTENT_KEY = /^order:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):winback$/i;

/**
 * An admin confirmed that an unclear win-back did go out (Settings > Needs review): its job runs once more and only records the row as
 * sent (`confirmed`), whatever the switch and the settings say by then. A no-op for any other key.
 */
export async function queueConfirmedWinbackTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const orderId = INTENT_KEY.exec(intentKey)?.[1];
  if (!orderId) return;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    SELECT ${WINBACK_JOB},${accountId}::uuid,${JSON.stringify({ orderId, confirmed: true })}::jsonb,${`needs-review:${intentId}`}
    WHERE EXISTS (SELECT 1 FROM contact_nudges WHERE account_id=${accountId}::uuid AND kind=${WINBACK_NUDGE_KIND} AND subject_key=${orderId}
      AND status IN ('pending','outcome_unknown'))
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** Record a win-back as sent from its accepted intent, at the time that intent was claimed (not the time of the review). */
async function recordConfirmedWinback(accountId: string, orderId: string): Promise<string | null> {
  const changed = await worker(accountId, (tx) => tx.$executeRaw`
    UPDATE contact_nudges n SET status='sent', reason=NULL, settled_at=i.created_at FROM outbound_intents i
    WHERE n.account_id=${accountId}::uuid AND n.kind=${WINBACK_NUDGE_KIND} AND n.subject_key=${orderId} AND n.status IN ('pending','outcome_unknown')
      AND i.account_id=n.account_id AND i.idempotency_key=${`${accountId}:${winbackIntentKey(orderId)}`} AND i.status='accepted'`);
  return changed ? 'sent' : null;
}

const SCHEDULE_CHECK_MS = 10 * 60_000;
const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000);

// ---------------------------------------------------------------------------
// Settings

async function loadSettingsTx(tx: TenantTransaction, accountId: string): Promise<WinbackInput> {
  const [row] = await tx.$queryRaw<{ enabled: boolean; after_days: number; template_name: string | null; language: string | null;
    bps: number | null; hours: number | null; reorder_days: number | null }[]>`
    SELECT winback_enabled AS enabled, winback_after_days AS after_days, winback_template_name AS template_name, winback_language AS language,
      winback_coupon_bps AS bps, winback_coupon_hours AS hours, external_reorder_after_days AS reorder_days
    FROM shop_marketing_settings WHERE account_id=${accountId}::uuid`;
  if (!row) return { enabled: false, after_days: LIMITS.daysDefault, template: null, coupon: null, external_reorder_after_days: null };
  return {
    enabled: row.enabled, after_days: row.after_days,
    template: row.template_name && row.language ? { name: row.template_name, language: row.language } : null,
    coupon: row.bps !== null && row.hours !== null ? { percent_bps: row.bps, hours: row.hours } : null,
    external_reorder_after_days: row.reorder_days,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown, min: number, max: number, field: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new StoreError('invalid', { field });
  return value;
};

/** A PUT body (WinbackInput). Throws StoreError invalid naming the field. */
export function parseWinbackSettings(body: unknown): WinbackInput {
  if (!isObject(body) || typeof body.enabled !== 'boolean') throw new StoreError('invalid', { field: 'enabled' });
  const after_days = integer(body.after_days, LIMITS.daysMin, LIMITS.daysMax, 'after_days');
  let template: WinbackInput['template'] = null;
  if (body.template !== null) {
    if (!isObject(body.template)) throw new StoreError('invalid', { field: 'template' });
    const name = typeof body.template.name === 'string' ? body.template.name.trim() : '';
    if (name.length < 1 || name.length > 512) throw new StoreError('invalid', { field: 'template.name' });
    const language = typeof body.template.language === 'string' ? body.template.language.trim() : '';
    if (language.length < 2 || language.length > 15) throw new StoreError('invalid', { field: 'template.language' });
    template = { name, language };
  }
  if (body.enabled && !template) throw new StoreError('invalid', { field: 'template' });
  if (body.coupon !== null && !isObject(body.coupon)) throw new StoreError('invalid', { field: 'coupon' });
  const coupon = body.coupon === null ? null : {
    percent_bps: integer(body.coupon.percent_bps, LIMITS.bpsMin, LIMITS.bpsMax, 'coupon.percent_bps'),
    hours: integer(body.coupon.hours, LIMITS.hoursMin, LIMITS.hoursMax, 'coupon.hours'),
  };
  const external_reorder_after_days = body.external_reorder_after_days === null ? null
    : integer(body.external_reorder_after_days, LIMITS.reorderDaysMin, LIMITS.reorderDaysMax, 'external_reorder_after_days');
  return { enabled: body.enabled, after_days, template, coupon, external_reorder_after_days };
}

/** The published shop's handle (null without one) and whether its checkout is open. */
async function shopTx(tx: TenantTransaction, accountId: string): Promise<{ handle: string | null; checkout: boolean }> {
  const [row] = await tx.$queryRaw<{ handle: string | null; checkout: boolean }[]>`
    SELECT (SELECT handle FROM shop_storefronts WHERE account_id=${accountId}::uuid AND published LIMIT 1) AS handle,
      COALESCE((SELECT checkout_enabled FROM commerce_settings WHERE account_id=${accountId}::uuid), false) AS checkout`;
  return row;
}

/** Why the saved template and code cannot go out to anyone right now, or null. Pure. */
function setupRefusal(bodyText: string | null | undefined, coupon: WinbackInput['coupon'], shop: { handle: string | null; checkout: boolean }): string | null {
  const variables = extractVariableIndices(bodyText ?? '');
  if ((coupon || variables.includes(2)) && !shop.handle) return 'no_shop_link';
  if (coupon && !shop.checkout) return 'checkout_off';
  // Edited since it was saved here: the code would be missing, or a variable would go out empty.
  return variables.some((n) => n > (coupon ? 4 : 2)) || (coupon && !variables.includes(3)) ? 'template_refused' : null;
}

const isMarketing = (template: { category?: string | null } | null) => String(template?.category ?? '').toUpperCase() === 'MARKETING';
const isApproved = (template: { status?: string | null } | null) => String(template?.status ?? '').toUpperCase() === 'APPROVED';

async function viewTx(tx: TenantTransaction, accountId: string): Promise<WinbackView> {
  const settings = await loadSettingsTx(tx, accountId);
  const template = settings.template ? await loadTemplate(tx, accountId, settings.template.name, settings.template.language) : null;
  const stats = await tx.$queryRaw<{ status: NudgeStatus; count: number }[]>`
    SELECT s.status, count(*)::int AS count FROM (
      -- "It was sent" in Needs review settles only the intent: such a row counts as sent.
      SELECT CASE WHEN n.status='outcome_unknown' AND EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=n.account_id
        AND i.idempotency_key = n.account_id::text || ':order:' || n.subject_key || ':winback' AND i.status='accepted') THEN 'sent' ELSE n.status END AS status
      FROM contact_nudges n WHERE n.account_id=${accountId}::uuid AND n.kind=${WINBACK_NUDGE_KIND} AND n.created_at > now() - interval '30 days') s
    GROUP BY s.status ORDER BY s.status`;
  return {
    available: true, ...settings, template_usable: isMarketing(template) && isApproved(template),
    segments_ready: rfmSegmentsEnabled() && await rfmReady(tx, accountId),
    external_orders_on: externalOrdersEnabled(),
    reorder_template_set: await noticeTemplate(tx, accountId, 'repeat_purchase') !== null,
    stats,
  };
}

export async function getWinbackSettings(ctx: TenantContext): Promise<WinbackView> {
  if (!winbackRemindersEnabled()) return { available: false };
  return withTenant(ctx, (tx) => viewTx(tx, ctx.accountId));
}

/**
 * Save the settings (admins; RLS refuses anyone else). The template must exist here as a MARKETING one; {{3}} and {{4}} (the code
 * and its hours) need a code and a code needs {{3}}; {{2}} (the shop link) and a code need a published shop, and a code an open
 * checkout. Checked only while turning or keeping it on, so a broken template or closed shop never stops an admin from turning it
 * off, and all of it again when a message is sent.
 */
export async function saveWinbackSettings(ctx: TenantContext & { userId: string }, input: WinbackInput): Promise<WinbackView> {
  const { enabled, after_days, template, coupon, external_reorder_after_days } = input;
  return withTenant(ctx, async (tx) => {
    const invalid = (field: string, reason: string) => new StoreError('invalid', { field, reason });
    let usesLink = false;
    if (enabled && template) {
      const found = await loadTemplate(tx, ctx.accountId, template.name, template.language);
      if (!isMarketing(found)) throw invalid('template', 'template');
      const variables = extractVariableIndices(found?.body_text ?? '');
      if (coupon && !variables.includes(3)) throw invalid('template', 'template_needs_code');
      if (variables.some((n) => n > (coupon ? 4 : 2))) throw invalid('template', 'template_has_code');
      usesLink = variables.includes(2);
    }
    if (enabled && (coupon || usesLink)) {
      const shop = await shopTx(tx, ctx.accountId);
      if (!shop.handle || (coupon && !shop.checkout)) throw invalid(coupon ? 'coupon' : 'template', 'needs_shop');
    }
    await tx.$executeRaw`INSERT INTO shop_marketing_settings(account_id,winback_enabled,winback_after_days,winback_template_name,winback_language,
        winback_coupon_bps,winback_coupon_hours,external_reorder_after_days)
      VALUES(${ctx.accountId}::uuid,${enabled},${after_days},${template?.name ?? null},${template?.language ?? null},
        ${coupon?.percent_bps ?? null}::int,${coupon?.hours ?? null}::int,${external_reorder_after_days}::int)
      ON CONFLICT (account_id) DO UPDATE SET winback_enabled=EXCLUDED.winback_enabled, winback_after_days=EXCLUDED.winback_after_days,
        winback_template_name=EXCLUDED.winback_template_name, winback_language=EXCLUDED.winback_language,
        winback_coupon_bps=EXCLUDED.winback_coupon_bps, winback_coupon_hours=EXCLUDED.winback_coupon_hours,
        external_reorder_after_days=EXCLUDED.external_reorder_after_days`;
    await auditStoreChange(tx, ctx, 'commerce.winback_updated', ctx.accountId,
      { enabled, after_days, has_coupon: coupon !== null, external_reorder_after_days });
    return viewTx(tx, ctx.accountId);
  });
}

// ---------------------------------------------------------------------------
// Finding the buyers

/** The workspace's local day while it is between 10:00 and 20:00 there, else null. Pure. */
export function winbackDue(timezone: string | null | undefined, now: Date): { localDay: string } | null {
  const zone = workspaceZoneOf(timezone);
  const hour = Number(localParts(now, zone).hhmm.slice(0, 2));
  return hour < LIMITS.fromHour || hour >= LIMITS.untilHour ? null : { localDay: localDay(now, zone) };
}

let lastScheduleCheck = 0;
export function resetWinbackScheduleForTests(): void {
  lastScheduleCheck = 0;
}

/** Queues one scan per workspace that turned win-back on and local day. Returns 0 without a query while the switch is off. */
export async function scheduleWinbackScans(now: number = Date.now(), force = false): Promise<number> {
  if (!winbackRemindersEnabled()) return 0;
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string; timezone: string | null }[]>`
    SELECT account_id::text AS account_id, timezone FROM crm_winback_accounts()`;
  const entries = rows.flatMap((row) => {
    const due = winbackDue(row.timezone, new Date(now));
    return due ? [{ tenantId: row.account_id, dedupeKey: `winback-scan:${row.account_id}:${due.localDay}` }] : [];
  });
  const queued = await enqueueTenantJobs(WINBACK_SCAN_JOB, {}, entries, 2);
  lastScheduleCheck = now;
  return queued;
}

/**
 * The commerce.winback_scan job: queue the buyers who passed N days within the last 7, oldest first, 500 a day. While the template,
 * the shop, the number or the workspace cannot send, nothing is queued or recorded, so a buyer is still found later inside those 7 days. An order that
 * already had its job is left out, so it cannot use up the 500 day after day. Returns how many it queued.
 */
export async function runWinbackScan(accountId: string, now: Date = new Date()): Promise<number> {
  if (!winbackRemindersEnabled() || !rfmSegmentsEnabled()) return 0;
  return worker(accountId, async (tx) => {
    const { enabled, after_days, template: saved, coupon } = await loadSettingsTx(tx, accountId);
    if (!enabled || !saved || await isSuspended(tx, accountId)) return 0;
    const template = await loadTemplate(tx, accountId, saved.name, saved.language);
    if (!isMarketing(template) || !isApproved(template)) return 0;
    if (setupRefusal(template?.body_text, coupon, await shopTx(tx, accountId))) return 0;
    if (await tx.whatsapp_config.count({ where: { account_id: accountId, ...usableNumberWhere } }) === 0) return 0;
    const crossed = daysBefore(now, after_days), oldest = daysBefore(now, after_days + LIMITS.crossingDays), capSince = daysBefore(now, LIMITS.capDays);
    return tx.$executeRaw`
      INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
      SELECT ${WINBACK_JOB}, ${accountId}::uuid, jsonb_build_object('orderId', d.id), 'winback:' || d.id FROM (
        SELECT o.id FROM contact_purchase_stats s
        JOIN contacts c ON c.account_id=s.account_id AND c.id=s.contact_id AND c.blocked_at IS NULL AND c.opted_out_at IS NULL AND c.archived_at IS NULL
        JOIN LATERAL (SELECT l.id, l.created_at FROM orders l WHERE l.account_id=s.account_id AND l.contact_id=s.contact_id
            AND l.paid_at IS NOT NULL AND l.status NOT IN ('cancelled','expired') ORDER BY l.created_at DESC, l.id DESC LIMIT 1) o ON true
        WHERE s.account_id=${accountId}::uuid AND s.last_order_at > ${oldest} AND s.last_order_at <= ${crossed}
          AND o.created_at > ${oldest} AND o.created_at <= ${crossed}
          AND NOT EXISTS (SELECT 1 FROM orders n WHERE n.account_id=s.account_id AND n.contact_id=s.contact_id
            AND n.created_at > ${crossed} AND n.status NOT IN ('cancelled','expired'))
          AND NOT EXISTS (SELECT 1 FROM contact_nudges g WHERE g.account_id=s.account_id AND g.kind=${WINBACK_NUDGE_KIND}
            AND g.subject_key=o.id::text)
          AND NOT EXISTS (SELECT 1 FROM contact_nudges g WHERE g.account_id=s.account_id AND g.contact_id=s.contact_id AND g.kind=${WINBACK_NUDGE_KIND}
            AND g.status IN ('pending','sent','outcome_unknown') AND GREATEST(g.created_at, COALESCE(g.settled_at, g.created_at)) > ${capSince})
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'winback:' || o.id)
        ORDER BY s.last_order_at, s.contact_id LIMIT ${LIMITS.perDay}) d
      ON CONFLICT(dedupe_key) DO NOTHING`;
  });
}

// ---------------------------------------------------------------------------
// The message

type Settled = Exclude<NudgeStatus, 'pending'>;
type Plan =
  | { kind: 'done'; result: string | null }
  | { kind: 'send'; send: Omit<CartSend, 'conversationId'>; conversationId: string | null; phone: string | null; configId: string };

/** Close a claimed row. Only a waiting row changes, except that a send known to have gone out replaces outcome_unknown. */
async function closeTx(tx: TenantTransaction, accountId: string, orderId: string, status: Settled, reason: string | null): Promise<string> {
  [status, reason] = await outcomeTx(tx, accountId, winbackIntentKey(orderId), status, reason);
  await tx.$executeRaw`UPDATE contact_nudges SET status=${status}, reason=${reason}, settled_at=now()
    WHERE account_id=${accountId}::uuid AND kind=${WINBACK_NUDGE_KIND} AND subject_key=${orderId}
      AND (status='pending' OR (status='outcome_unknown' AND ${status}::text='sent'))`;
  return reason ?? status;
}

/**
 * The message's code: the one on its row while it has an hour left, else a new one saved there. A row an admin reopened with
 * "Send again" can be days old: there the code needs the shortest offer an admin can set (the worker cannot extend a code).
 */
async function winbackCouponTx(tx: TenantTransaction, accountId: string, orderId: string, coupon: NonNullable<WinbackInput['coupon']>,
  saved: string | null, reopened: boolean, now: Date): Promise<{ code: string; hours: number }> {
  const existing = saved ? await findCouponTx(tx, accountId, saved) : null;
  const hoursLeft = existing?.ends_at ? Math.floor((existing.ends_at.getTime() - now.getTime()) / 3_600_000) : 0;
  if (existing && hoursLeft >= (reopened ? LIMITS.hoursMin : 1)) return { code: existing.code, hours: hoursLeft };
  const { code } = await issueAutoCouponTx(tx, accountId, { source: 'winback', percentBps: coupon.percent_bps, hours: coupon.hours, now });
  await tx.$executeRaw`UPDATE contact_nudges SET coupon_code=${code}
    WHERE account_id=${accountId}::uuid AND kind=${WINBACK_NUDGE_KIND} AND subject_key=${orderId}`;
  return { code, hours: coupon.hours };
}

function planWinback(accountId: string, orderId: string, now: Date): Promise<Plan> {
  return worker(accountId, async (tx): Promise<Plan> => {
    const none: Plan = { kind: 'done', result: null };
    const settings = await loadSettingsTx(tx, accountId);
    if (!settings.enabled || !settings.template) return none;
    const [order] = await tx.$queryRaw<{ contact_id: string | null; conversation_id: string | null; whatsapp_config_id: string | null;
      source: string; counted: boolean }[]>`
      SELECT contact_id::text AS contact_id, conversation_id::text AS conversation_id, whatsapp_config_id::text AS whatsapp_config_id, source,
        (paid_at IS NOT NULL AND status NOT IN ('cancelled','expired')) AS counted
      FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
    if (!order?.contact_id) return none;
    const contactId = order.contact_id;
    // One contact's jobs follow each other, so two of them cannot both pass the 90-day cap.
    await lockContactNudgesTx(tx, accountId, contactId);

    const [row] = await tx.$queryRaw<{ status: NudgeStatus; coupon_code: string | null }[]>`SELECT status, coupon_code FROM contact_nudges
      WHERE account_id=${accountId}::uuid AND kind=${WINBACK_NUDGE_KIND} AND subject_key=${orderId}`;
    if (row && row.status !== 'pending' && row.status !== 'outcome_unknown') return none;
    const intentKey = `${accountId}:${winbackIntentKey(orderId)}`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${intentKey}`;
    const close = async (status: Settled, reason: string | null): Promise<Plan> =>
      ({ kind: 'done', result: await closeTx(tx, accountId, orderId, status, reason) });
    // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
    if (intent?.status === 'accepted') return close('sent', null);
    if (row?.status === 'outcome_unknown') {
      if (intent) return none;
      const cleared = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND starts_with(idempotency_key, ${`${intentKey}#reviewed:`}) LIMIT 1`;
      if (!cleared.length) return none;
      await tx.$executeRaw`UPDATE contact_nudges SET status='pending', reason=NULL, settled_at=NULL
        WHERE account_id=${accountId}::uuid AND kind=${WINBACK_NUDGE_KIND} AND subject_key=${orderId}`;
    }
    if (intent?.status === 'failed') return close('failed', 'provider_rejected');
    if (intent) return close('outcome_unknown', 'uncertain');

    const [contact] = await tx.$queryRaw<(ContactRow & { archived_at: Date | null })[]>`
      SELECT id::text AS id, name, phone, wa_user_id, blocked_at, opted_out_at, archived_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    if (!contact) return none;
    const skip = async (reason: string): Promise<Plan> => {
      // Claimed by an earlier attempt, or opened again by "Send again".
      if (row) return close('skipped', reason);
      await tx.$executeRaw`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,reason,settled_at)
        VALUES(${accountId}::uuid,${contactId}::uuid,${WINBACK_NUDGE_KIND},${orderId},'skipped',${reason},now())
        ON CONFLICT (account_id,kind,subject_key) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason, settled_at=EXCLUDED.settled_at
        WHERE contact_nudges.status='pending'`;
      return { kind: 'done', result: reason };
    };

    if (!order.counted) return skip('order_cancelled');
    const [{ ordered }] = await tx.$queryRaw<{ ordered: boolean }[]>`SELECT EXISTS (SELECT 1 FROM orders WHERE account_id=${accountId}::uuid
      AND contact_id=${contactId}::uuid AND created_at > ${daysBefore(now, settings.after_days)} AND status NOT IN ('cancelled','expired')) AS ordered`;
    if (ordered) return skip('order_placed');
    const consent = await contactMarketingRefusalTx(tx, accountId, contact);
    if (consent) return skip(consent);
    // A07 (152): archived since the scan, or before an admin's "Send again".
    if (contact.archived_at) return skip('contact_archived');
    // The later of claim and settle: an admin's "Send again" can go out days after the claim.
    const [{ recent }] = await tx.$queryRaw<{ recent: boolean }[]>`SELECT EXISTS (SELECT 1 FROM contact_nudges WHERE account_id=${accountId}::uuid
      AND contact_id=${contactId}::uuid AND kind=${WINBACK_NUDGE_KIND} AND subject_key<>${orderId} AND status IN ('pending','sent','outcome_unknown')
      AND GREATEST(created_at, COALESCE(settled_at, created_at)) > ${daysBefore(now, LIMITS.capDays)}) AS recent`;
    if (recent || await recentReorderTx(tx, accountId, contactId) || await recentNudgeTx(tx, accountId, contactId, ['product_pick'])) return skip('cooldown');

    if (await isSuspended(tx, accountId)) return skip('workspace_suspended');
    if (!resolveContactSendTarget(contact)) return skip('no_address');
    // None yet is usual for a store order: the chat is opened just before the send.
    const conversation = await pickConversation(tx, accountId, contactId, order.conversation_id);
    // Not a service message: an agent's takeover of the chat holds it back.
    if (conversation?.bot_paused) return skip('bot_paused');
    // Staff deleted this chat and the job has not run yet: a message now would keep it alive.
    if (conversation && await chatBeingDeleted(tx, accountId, conversation.id)) return skip('no_conversation');
    let config;
    try {
      if (conversation) assertWhatsAppConversation(conversation);
      config = await getNumberConfig(tx, accountId, conversation?.whatsapp_config_id ?? order.whatsapp_config_id);
    } catch (error) {
      if (error instanceof NoNumberError) return skip('number_unavailable');
      throw error;
    }
    if (isNumberDisconnected(config)) return skip('number_unavailable');

    // Always the approved marketing template, also inside the 24-hour window.
    const template = await loadTemplate(tx, accountId, settings.template.name, settings.template.language);
    const refusal = orderTemplateOutcome(template, config, 'MARKETING');
    if (refusal) return skip(refusal.reason ?? 'template_refused');
    const { coupon } = settings;
    const shop = await shopTx(tx, accountId);
    const unusable = setupRefusal(template?.body_text, coupon, shop);
    if (unusable) return skip(unusable);
    // Our code works only at the Bodhinox checkout, where this buyer did not order.
    if (coupon && isExternalOrderSource(order.source)) return skip('coupon_not_for_store');

    // Nothing can refuse it any more: claim the row (under the lock), then make its code, before anything leaves.
    await tx.$executeRaw`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key)
      VALUES(${accountId}::uuid,${contactId}::uuid,${WINBACK_NUDGE_KIND},${orderId}) ON CONFLICT (account_id,kind,subject_key) DO NOTHING`;
    const issued = coupon ? await winbackCouponTx(tx, accountId, orderId, coupon, row?.coupon_code ?? null,
      row?.status === 'outcome_unknown', now) : null;
    return {
      kind: 'send', conversationId: conversation?.id ?? null, phone: contact.phone, configId: config.id,
      // {{1}} customer name, {{2}} the shop link, {{3}} the code, {{4}} the hours it is valid.
      send: { contactId, text: null, template, values: [contact.name || '-', shop.handle ? await shopBaseUrlTx(tx, accountId, shop.handle) : '-',
        issued?.code ?? '-', issued ? String(issued.hours) : '-'] },
    };
  });
}

/** Run one win-back: 'sent', 'uncertain', the reason it was not sent, or null when there was nothing to do. */
export async function handleWinbackJob(accountId: string, { orderId, confirmed }: { orderId: string; confirmed?: boolean }, now = new Date()): Promise<string | null> {
  if (confirmed) return recordConfirmedWinback(accountId, orderId);
  if (!winbackRemindersEnabled()) return null;
  const p = await planWinback(accountId, orderId, now);
  if (p.kind === 'done') return p.result;
  const settle = (status: Settled, reason: string | null) => worker(accountId, (tx) => closeTx(tx, accountId, orderId, status, reason));
  const conversationId = p.conversationId
    ?? await resolveBuyerConversation(accountId, { contactId: p.send.contactId, phone: p.phone, configId: p.configId });
  if (!conversationId) return settle('skipped', 'no_conversation');
  // Once more just before the send: the row may have been claimed by an earlier attempt, before another reminder went out.
  const held = await worker(accountId, async (tx) => {
    await lockContactNudgesTx(tx, accountId, p.send.contactId);
    if (await recentReorderTx(tx, accountId, p.send.contactId) || await recentNudgeTx(tx, accountId, p.send.contactId, ['product_pick']))
      return closeTx(tx, accountId, orderId, 'skipped', 'cooldown');
    // Now it counts for the reorder reminder, also when it was claimed days ago.
    await tx.$executeRaw`UPDATE contact_nudges SET updated_at=now()
      WHERE account_id=${accountId}::uuid AND kind=${WINBACK_NUDGE_KIND} AND subject_key=${orderId} AND status='pending'`;
    return null;
  });
  if (held) return held;
  try {
    await dispatchCartMessage(accountId, winbackIntentKey(orderId), { ...p.send, conversationId });
  } catch (error) {
    if (error instanceof UncertainDispatchError) return settle('outcome_unknown', 'uncertain');
    if (rejectedByProvider(error)) return settle('failed', 'provider_rejected');
    const stop = stopReason(error);
    if (stop) return settle('skipped', stop);
    throw error; // nothing was settled: the job's retry decides from the row and the intent
  }
  return settle('sent', null);
}
