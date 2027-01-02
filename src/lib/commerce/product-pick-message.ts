/**
 * The automatic message with a recommended product (backlog 357), behind PRODUCT_PICKS_ENABLED and the workspace's own switch: one
 * approved marketing template to a customer, with the pick of product-picks.ts.
 *
 * commerce.product_pick_scan runs once per workspace and local day between 10:00 and 20:00. It queues one commerce.product_pick job
 * for up to 500 people who bought in the last 180 days or looked in the last 30 (views are kept no longer) and had no order in the last 7, those looked at longest ago first.
 *
 * Ledger: contact_nudges, kind 'product_pick', subject_key '<contactId>:<yyyymmdd>' (the scan's day). Every check is made again when
 * the job runs, under the contact's nudge lock: marketing opt-in (a yes given only to Shopify or WooCommerce is not enough), opt-out,
 * one message in the chosen number of days, none within a day of a browse, win-back or reorder reminder, an agent in the chat, and a product
 * that fits. Quiet hours hold the message until they end; without them it goes out in the scan's hours only. The weekly limit counts
 * it. Every refusal is recorded before dispatchOnce; an unclear outcome closes the row as outcome_unknown and is never sent again by
 * itself, only by an admin's "Send again" in Settings > Needs review, with every check.
 * Logs carry ids and codes only: no phone number, product name or link.
 */
import { localDay, workspaceZoneOf } from '@/lib/analytics/range';
import { localParts } from '@/lib/appointments/time';
import { isSuspended } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { chatBeingDeleted } from '@/lib/inbox/chat-delete-guard';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { checkSendGuard, guardWakeAt, loadActiveSendGuard, quietHoldUntil, releaseUnsent, releaseUntried, type ActiveSendGuard } from '@/lib/send-guard/guard';
import { assertWhatsAppConversation, getNumberConfig, isNumberDisconnected, NoNumberError, usableNumberWhere } from '@/lib/whatsapp/numbers';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import type { NudgeStatus } from './browse-reminder-config';
import { dispatchCartMessage, outcomeTx, pickConversation, rejectedByProvider, stopReason, type CartSend, type ContactRow } from './cart-followup-jobs';
import { contactMarketingRefusalTx } from './contact-marketing-consent';
import { lockContactNudgesTx, MARKETING_GAP_HOURS, recentReorderTx } from './marketing-gap';
import { loadTemplate, orderTemplateOutcome, worker } from './order-followup';
import { loadPickLinkTx } from './product-picks';
import { PICK_LIMITS as LIMITS, productPicksEnabled, type PickMessageInput, type PickMessageView } from './product-picks-config';
import { auditStoreChange, StoreError } from './store-settings';

export const PRODUCT_PICK_SCAN_JOB = 'commerce.product_pick_scan';
export const PRODUCT_PICK_JOB = 'commerce.product_pick';
export const PRODUCT_PICK_KIND = 'product_pick';
export const pickIntentKey = (key: string) => `product_pick:${key}`;

const INTENT_KEY = /^product_pick:(([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):\d{8})$/i;
const SCHEDULE_CHECK_MS = 10 * 60_000;
const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000);

export interface PickJobPayload { contactId: string; key: string; confirmed?: boolean }

/**
 * An admin confirmed that an unclear message did go out (Settings > Needs review): its job runs once more and only records the row as
 * sent, whatever the switch and the settings say by then. A no-op for any other key.
 */
export async function queueConfirmedPickTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const match = INTENT_KEY.exec(intentKey);
  if (!match) return;
  const [, key, contactId] = match;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    SELECT ${PRODUCT_PICK_JOB},${accountId}::uuid,${JSON.stringify({ contactId, key, confirmed: true })}::jsonb,${`needs-review:${intentId}`}
    WHERE EXISTS (SELECT 1 FROM contact_nudges WHERE account_id=${accountId}::uuid AND kind=${PRODUCT_PICK_KIND} AND subject_key=${key}
      AND status IN ('pending','outcome_unknown'))
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

// ---------------------------------------------------------------------------
// Settings

async function loadSettingsTx(tx: TenantTransaction, accountId: string): Promise<PickMessageInput> {
  const [row] = await tx.$queryRaw<{ enabled: boolean; gap_days: number; template_name: string | null; language: string | null }[]>`
    SELECT product_pick_enabled AS enabled, product_pick_gap_days AS gap_days, product_pick_template_name AS template_name,
      product_pick_language AS language
    FROM shop_marketing_settings WHERE account_id=${accountId}::uuid`;
  if (!row) return { enabled: false, gap_days: LIMITS.gapDefault, template: null };
  return { enabled: row.enabled, gap_days: row.gap_days,
    template: row.template_name && row.language ? { name: row.template_name, language: row.language } : null };
}

/** A PUT body (PickMessageInput). Throws StoreError invalid naming the field. */
export function parsePickSettings(body: unknown): PickMessageInput {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const invalid = (field: string) => new StoreError('invalid', { field });
  if (typeof b.enabled !== 'boolean') throw invalid('enabled');
  const gap = b.gap_days;
  if (typeof gap !== 'number' || !Number.isInteger(gap) || gap < LIMITS.gapMin || gap > LIMITS.gapMax) throw invalid('gap_days');
  let template: PickMessageInput['template'] = null;
  if (b.template !== null) {
    const raw = (b.template && typeof b.template === 'object' ? b.template : {}) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    template = { name: text(raw.name), language: text(raw.language) };
    if (template.name.length < 1 || template.name.length > 512) throw invalid('template.name');
    if (template.language.length < 2 || template.language.length > 15) throw invalid('template.language');
  }
  if (b.enabled && !template) throw invalid('template');
  return { enabled: b.enabled, gap_days: gap, template };
}

const isMarketing = (template: { category?: string | null } | null) => String(template?.category ?? '').toUpperCase() === 'MARKETING';
const isApproved = (template: { status?: string | null } | null) => String(template?.status ?? '').toUpperCase() === 'APPROVED';
/** {{1}} name, {{2}} product, {{3}} link: the product has to be there, and a fourth would go out empty. */
const fitsPick = (template: { body_text?: string | null } | null) => {
  const variables = extractVariableIndices(template?.body_text ?? '');
  return variables.includes(2) && variables.every((n) => n <= 3);
};

const shopOpenTx = async (tx: TenantTransaction, accountId: string): Promise<boolean> =>
  (await tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_storefronts WHERE account_id=${accountId}::uuid AND published LIMIT 1`).length > 0;

async function viewTx(tx: TenantTransaction, accountId: string): Promise<PickMessageView> {
  const settings = await loadSettingsTx(tx, accountId);
  const template = settings.template ? await loadTemplate(tx, accountId, settings.template.name, settings.template.language) : null;
  const stats = await tx.$queryRaw<{ status: NudgeStatus; count: number }[]>`
    SELECT status, count(*)::int AS count FROM contact_nudges
    WHERE account_id=${accountId}::uuid AND kind=${PRODUCT_PICK_KIND} AND created_at > now() - interval '30 days' GROUP BY status ORDER BY status`;
  return { available: true, ...settings, template_usable: isMarketing(template) && isApproved(template) && fitsPick(template),
    shop_open: await shopOpenTx(tx, accountId), stats };
}

export async function getPickSettings(ctx: TenantContext): Promise<PickMessageView> {
  if (!productPicksEnabled()) return { available: false };
  return withTenant(ctx, (tx) => viewTx(tx, ctx.accountId));
}

/**
 * Save the settings (admins; RLS refuses anyone else). Template and shop are checked only while turning or keeping it on, so a
 * broken template never stops an admin from turning it off, and all of it again when a message is sent.
 */
export async function savePickSettings(ctx: TenantContext & { userId: string }, { enabled, gap_days, template }: PickMessageInput): Promise<PickMessageView> {
  return withTenant(ctx, async (tx) => {
    const invalid = (reason: string) => new StoreError('invalid', { field: 'template', reason });
    if (enabled && template) {
      const found = await loadTemplate(tx, ctx.accountId, template.name, template.language);
      if (!isMarketing(found)) throw invalid('template');
      if (!fitsPick(found)) throw invalid('template_variables');
      if (!(await shopOpenTx(tx, ctx.accountId))) throw invalid('needs_shop');
    }
    await tx.$executeRaw`INSERT INTO shop_marketing_settings(account_id,product_pick_enabled,product_pick_gap_days,product_pick_template_name,product_pick_language)
      VALUES(${ctx.accountId}::uuid,${enabled},${gap_days},${template?.name ?? null},${template?.language ?? null})
      ON CONFLICT (account_id) DO UPDATE SET product_pick_enabled=EXCLUDED.product_pick_enabled, product_pick_gap_days=EXCLUDED.product_pick_gap_days,
        product_pick_template_name=EXCLUDED.product_pick_template_name, product_pick_language=EXCLUDED.product_pick_language`;
    await auditStoreChange(tx, ctx, 'commerce.product_pick_updated', ctx.accountId, { enabled, gap_days, has_template: template !== null });
    return viewTx(tx, ctx.accountId);
  });
}

// ---------------------------------------------------------------------------
// Finding the customers

/** The workspace's local day while it is between 10:00 and 20:00 there, else null. Pure. */
export function pickScanDay(timezone: string | null | undefined, now: Date): string | null {
  const zone = workspaceZoneOf(timezone);
  const hour = Number(localParts(now, zone).hhmm.slice(0, 2));
  return hour < LIMITS.fromHour || hour >= LIMITS.untilHour ? null : localDay(now, zone).replaceAll('-', '');
}

let lastScheduleCheck = 0;
export function resetPickScheduleForTests(): void {
  lastScheduleCheck = 0;
}

/** Queues one scan per workspace that turned the message on and local day. Returns 0 without a query while the switch is off. */
export async function schedulePickScans(now: number = Date.now(), force = false): Promise<number> {
  if (!productPicksEnabled()) return 0;
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string; timezone: string | null }[]>`
    SELECT account_id::text AS account_id, timezone FROM crm_product_pick_accounts()`;
  // Two at most at the same moment: it is another day on the other side of the date line.
  const days = new Map<string, { tenantId: string; dedupeKey: string }[]>();
  for (const row of rows) {
    const day = pickScanDay(row.timezone, new Date(now));
    if (day) days.set(day, [...(days.get(day) ?? []), { tenantId: row.account_id, dedupeKey: `product-pick-scan:${row.account_id}:${day}` }]);
  }
  let queued = 0;
  for (const [day, entries] of days) queued += await enqueueTenantJobs(PRODUCT_PICK_SCAN_JOB, { day }, entries, 2);
  lastScheduleCheck = now;
  return queued;
}

/**
 * The commerce.product_pick_scan job. While the template, the shop, the number or the workspace cannot send, nothing is queued.
 * Everyone looked at leaves a row in contact_nudges and steps back behind those not looked at yet, so people who may not get
 * the message never use up the 500 of every day. Returns how many it queued.
 */
export async function runPickScan(accountId: string, day: string, now: Date = new Date()): Promise<number> {
  if (!productPicksEnabled()) return 0;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const { enabled, gap_days, template: saved } = await loadSettingsTx(tx, accountId);
    if (!enabled || !saved || await isSuspended(tx, accountId)) return 0;
    const template = await loadTemplate(tx, accountId, saved.name, saved.language);
    if (!isMarketing(template) || !isApproved(template) || !fitsPick(template) || !(await shopOpenTx(tx, accountId))) return 0;
    if (await tx.whatsapp_config.count({ where: { account_id: accountId, ...usableNumberWhere } }) === 0) return 0;
    const active = daysBefore(now, LIMITS.windowDays);
    return tx.$executeRaw`
      INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
      SELECT ${PRODUCT_PICK_JOB}, ${accountId}::uuid, jsonb_build_object('contactId', d.id, 'key', d.id || ':' || ${day}::text),
        'product_pick:' || d.id || ':' || ${day}::text
      FROM (
        -- One pass over the orders, views and earlier messages, so a big store never joins its orders to themselves.
        WITH people AS (
          SELECT r.id, bool_or(r.active) AS active, max(r.ordered_at) AS ordered_at, bool_or(r.agreed) AS agreed, max(r.at) AS at, max(r.sent_at) AS sent_at
          FROM (
            SELECT o.contact_id AS id, COALESCE(o.paid_at > ${active}, false) AND o.status NOT IN ('cancelled','expired') AS active,
              CASE WHEN o.status NOT IN ('cancelled','expired') THEN o.created_at END AS ordered_at, COALESCE(o.marketing_opt_in, false) AS agreed,
              NULL::timestamptz AS at, NULL::timestamptz AS sent_at
            FROM orders o WHERE o.account_id=${accountId}::uuid AND o.contact_id IS NOT NULL
            UNION ALL
            SELECT w.contact_id, true, NULL, false, NULL, NULL FROM shop_product_views w WHERE w.account_id=${accountId}::uuid AND w.viewed_at > ${active}
            UNION ALL
            SELECT g.contact_id, false, NULL, false, GREATEST(g.created_at, COALESCE(g.settled_at, g.created_at)),
              CASE WHEN g.status IN ('pending','sent','outcome_unknown') THEN GREATEST(g.created_at, COALESCE(g.settled_at, g.created_at)) END
            FROM contact_nudges g WHERE g.account_id=${accountId}::uuid AND g.kind=${PRODUCT_PICK_KIND}
          ) r GROUP BY r.id
        )
        SELECT c.id FROM people e
        JOIN contacts c ON c.account_id=${accountId}::uuid AND c.id=e.id AND c.blocked_at IS NULL AND c.opted_out_at IS NULL AND c.archived_at IS NULL
        -- Without one of these two answers there is no opt-in (contactMarketingRefusalTx); the job checks which is the newest.
        WHERE e.active AND (c.opted_in_at IS NOT NULL OR e.agreed)
          AND (e.ordered_at IS NULL OR e.ordered_at <= ${daysBefore(now, LIMITS.afterOrderDays)})
          AND (e.at IS NULL OR e.at <= ${daysBefore(now, LIMITS.retryDays)}) AND (e.sent_at IS NULL OR e.sent_at <= ${daysBefore(now, gap_days)})
        ORDER BY e.at NULLS FIRST, c.id LIMIT ${LIMITS.perDay}) d
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }, getWorkerPrisma(), { timeoutMs: 120_000 });
}

// ---------------------------------------------------------------------------
// The message

type Settled = Exclude<NudgeStatus, 'pending'>;
type Plan = { kind: 'done'; result: string | null } | { kind: 'send'; send: CartSend; phone: string | null };

/** Close a claimed row. Only a waiting row changes, except that a send known to have gone out replaces outcome_unknown. */
async function closeTx(tx: TenantTransaction, accountId: string, key: string, status: Settled, reason: string | null): Promise<string> {
  [status, reason] = await outcomeTx(tx, accountId, pickIntentKey(key), status, reason);
  await tx.$executeRaw`UPDATE contact_nudges SET status=${status}, reason=${reason}, settled_at=now()
    WHERE account_id=${accountId}::uuid AND kind=${PRODUCT_PICK_KIND} AND subject_key=${key}
      AND (status='pending' OR (status='outcome_unknown' AND ${status}::text='sent'))`;
  return reason ?? status;
}

/** Record a message as sent from its accepted intent, at the time that intent was claimed (not the time of the review). */
async function recordConfirmedPick(accountId: string, key: string): Promise<string | null> {
  const changed = await worker(accountId, (tx) => tx.$executeRaw`
    UPDATE contact_nudges n SET status='sent', reason=NULL, settled_at=i.created_at FROM outbound_intents i
    WHERE n.account_id=${accountId}::uuid AND n.kind=${PRODUCT_PICK_KIND} AND n.subject_key=${key} AND n.status IN ('pending','outcome_unknown')
      AND i.account_id=n.account_id AND i.idempotency_key=${`${accountId}:${pickIntentKey(key)}`} AND i.status='accepted'`);
  return changed ? 'sent' : null;
}

/**
 * Wait for quiet hours to end: the same job again, at that time. Named after the job that waits, which may itself be the wake-up run
 * early by a slow clock: its own key would queue nothing.
 */
const holdTx = (tx: TenantTransaction, accountId: string, { contactId, key }: PickJobPayload, until: Date, jobId: string) => tx.$executeRaw`
  INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
  VALUES(${PRODUCT_PICK_JOB},${accountId}::uuid,${JSON.stringify({ contactId, key })}::jsonb,
    ${`product_pick:${key}:guard:${until.getTime()}:${jobId}`},${guardWakeAt(until)}) ON CONFLICT(dedupe_key) DO NOTHING`;

function planPick(accountId: string, payload: PickJobPayload, guard: ActiveSendGuard | null, jobId: string, now: Date): Promise<Plan> {
  const { contactId, key } = payload;
  return worker(accountId, async (tx): Promise<Plan> => {
    const none: Plan = { kind: 'done', result: null };
    // One contact's jobs follow each other, so two of them cannot both pass the limit per person.
    await lockContactNudgesTx(tx, accountId, contactId);
    const [row] = await tx.$queryRaw<{ status: NudgeStatus }[]>`SELECT status FROM contact_nudges
      WHERE account_id=${accountId}::uuid AND kind=${PRODUCT_PICK_KIND} AND subject_key=${key}`;
    if (row && row.status !== 'pending' && row.status !== 'outcome_unknown') return none;
    const intentKey = `${accountId}:${pickIntentKey(key)}`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${intentKey}`;
    const close = async (status: Settled, reason: string | null): Promise<Plan> =>
      ({ kind: 'done', result: await closeTx(tx, accountId, key, status, reason) });
    // An earlier attempt already claimed the send: its intent decides, whatever the settings say now, never a fresh plan.
    if (intent?.status === 'accepted') return close('sent', null);
    const settings = await loadSettingsTx(tx, accountId);
    /** An admin pressed "Send again" for this very message. */
    const sentAgain = async () => (await tx.$queryRaw<unknown[]>`SELECT 1 FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND starts_with(idempotency_key, ${`${intentKey}#reviewed:`}) LIMIT 1`).length > 0;
    if (row?.status === 'outcome_unknown') {
      if (intent || !settings.enabled || !(await sentAgain())) return none;
      await tx.$executeRaw`UPDATE contact_nudges SET status='pending', reason=NULL, settled_at=NULL
        WHERE account_id=${accountId}::uuid AND kind=${PRODUCT_PICK_KIND} AND subject_key=${key}`;
    }
    if (intent?.status === 'failed') return close('failed', 'provider_rejected');
    if (intent) return close('outcome_unknown', 'uncertain');

    const [contact] = await tx.$queryRaw<(ContactRow & { archived_at: Date | null })[]>`
      SELECT id::text AS id, name, phone, wa_user_id, blocked_at, opted_out_at, archived_at FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    if (!contact) return none;
    const skip = async (reason: string): Promise<Plan> => {
      // Claimed by an earlier attempt, or opened again by "Send again".
      if (row) return close('skipped', reason);
      await tx.$executeRaw`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,reason,settled_at)
        VALUES(${accountId}::uuid,${contactId}::uuid,${PRODUCT_PICK_KIND},${key},'skipped',${reason},now())
        ON CONFLICT (account_id,kind,subject_key) DO NOTHING`;
      return { kind: 'done', result: reason };
    };
    if (!settings.enabled || !settings.template) return row ? skip('disabled') : none;

    const consent = await contactMarketingRefusalTx(tx, accountId, contact, { storeYes: false });
    if (consent) return skip(consent);
    if (contact.archived_at) return skip('contact_archived');
    const [facts] = await tx.$queryRaw<{ ordered: boolean; recent: boolean; other: boolean; timezone: string | null }[]>`
      SELECT EXISTS (SELECT 1 FROM orders WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
          AND created_at > ${daysBefore(now, LIMITS.afterOrderDays)} AND status NOT IN ('cancelled','expired')) AS ordered,
        -- The later of claim and settle: an admin's "Send again" can go out days after the claim.
        EXISTS (SELECT 1 FROM contact_nudges WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND kind=${PRODUCT_PICK_KIND}
          AND subject_key<>${key} AND status IN ('pending','sent','outcome_unknown')
          AND GREATEST(created_at, COALESCE(settled_at, created_at)) > ${daysBefore(now, settings.gap_days)}) AS recent,
        EXISTS (SELECT 1 FROM contact_nudges WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND kind<>${PRODUCT_PICK_KIND}
          AND status IN ('pending','sent','outcome_unknown')
          AND GREATEST(updated_at, COALESCE(settled_at, created_at)) > ${new Date(now.getTime() - MARKETING_GAP_HOURS * 3_600_000)}) AS other,
        (SELECT timezone FROM workspace_inbox_settings WHERE account_id=${accountId}::uuid) AS timezone`;
    if (facts.ordered) return skip('order_placed');
    if (facts.recent || facts.other || await recentReorderTx(tx, accountId, contactId)) return skip('cooldown');

    if (await isSuspended(tx, accountId)) return skip('workspace_suspended');
    if (!resolveContactSendTarget(contact)) return skip('no_address');
    const conversation = await pickConversation(tx, accountId, contactId, null);
    if (!conversation || await chatBeingDeleted(tx, accountId, conversation.id)) return skip('no_conversation');
    // Not a service message: an agent's takeover of the chat holds it back.
    if (conversation.bot_paused) return skip('bot_paused');
    let config;
    try {
      assertWhatsAppConversation(conversation);
      config = await getNumberConfig(tx, accountId, conversation.whatsapp_config_id);
    } catch (error) {
      if (error instanceof NoNumberError) return skip('number_unavailable');
      throw error;
    }
    if (isNumberDisconnected(config)) return skip('number_unavailable');

    // Always the approved marketing template, also inside the 24-hour window.
    const template = await loadTemplate(tx, accountId, settings.template.name, settings.template.language);
    const refusal = orderTemplateOutcome(template, config, 'MARKETING');
    if (refusal) return skip(refusal.reason ?? 'template_refused');
    if (!fitsPick(template)) return skip('template_refused');
    const pick = await loadPickLinkTx(tx, accountId, contactId);
    if (!pick) return skip('no_pick');

    // Without quiet hours, a job that waited for hours (the worker was down) still sends nothing at night, nor does one tried again after
    // it had claimed its row. An admin's "Send again" may.
    if (!guard?.settings.quietHoursEnabled) {
      if (!pickScanDay(facts.timezone, now) && !(row && await sentAgain())) return skip('quiet_hours');
    } else {
      const until = quietHoldUntil(guard, contact.phone, now);
      if (until) {
        await holdTx(tx, accountId, payload, until, jobId);
        return { kind: 'done', result: 'held_quiet_hours' };
      }
    }

    // Nothing but the weekly limit can refuse it any more: claim the row (under the lock) before anything leaves.
    await tx.$executeRaw`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key)
      VALUES(${accountId}::uuid,${contactId}::uuid,${PRODUCT_PICK_KIND},${key})
      -- From now on it counts for the other reminders, also when it was claimed days ago.
      ON CONFLICT (account_id,kind,subject_key) DO UPDATE SET updated_at=now() WHERE contact_nudges.status='pending'`;
    return { kind: 'send', phone: contact.phone,
      send: { contactId, conversationId: conversation.id, text: null, template, values: [contact.name || '-', pick.name, pick.url] } };
  });
}

/** Run one message: 'sent', 'held_quiet_hours', 'uncertain', the reason it was not sent, or null when there was nothing to do. */
export async function handlePickJob(accountId: string, payload: PickJobPayload, jobId: string, now = new Date()): Promise<string | null> {
  if (payload.confirmed) return recordConfirmedPick(accountId, payload.key);
  if (!productPicksEnabled()) return null;
  const guard = await loadActiveSendGuard(accountId);
  const p = await planPick(accountId, payload, guard, jobId, now);
  if (p.kind === 'done') return p.result;
  const settle = (status: Settled, reason: string | null) => worker(accountId, (tx) => closeTx(tx, accountId, payload.key, status, reason));
  const key = pickIntentKey(payload.key);
  const verdict = await checkSendGuard({ accountId, contactId: payload.contactId, phone: p.phone, category: 'MARKETING', key, source: 'store_rule', now, guard });
  if (verdict.kind === 'skip') return settle('skipped', verdict.reason);
  if (verdict.kind === 'hold') {
    // Quiet hours began since the plan: the claimed row waits for the same job.
    await worker(accountId, (tx) => holdTx(tx, accountId, payload, verdict.until, jobId));
    return 'held_quiet_hours';
  }
  try {
    await dispatchCartMessage(accountId, key, p.send);
  } catch (error) {
    if (verdict.reserved) {
      // The slot of the weekly limit goes back when nothing left. After an unclear send it stays taken.
      await releaseUnsent(accountId, key, error);
      await releaseUntried(accountId, key);
    }
    if (error instanceof UncertainDispatchError) return settle('outcome_unknown', 'uncertain');
    if (rejectedByProvider(error)) return settle('failed', 'provider_rejected');
    const stop = stopReason(error);
    if (stop) return settle('skipped', stop);
    throw error; // nothing was settled: the job's retry decides from the row and the intent
  }
  return settle('sent', null);
}
