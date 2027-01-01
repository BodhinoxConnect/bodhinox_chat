// The "needs review" list (standardisation batch 5, item 6): every send whose outcome is
// uncertain, in one place for admins.
//
// A send through dispatchOnce (src/lib/jobs/dispatch.ts) that timed out, lost its connection or
// got a 5xx leaves its outbound intent 'unknown'; one whose worker died mid-send stays
// 'dispatching'. Neither is ever re-sent automatically. Listed here:
//   - 'unknown' intents, and
//   - 'dispatching' intents untouched for 10 minutes whose job is not running on a live lease
//     (the same 10 minutes as crm_ops_stuck_dispatching, which the ops alert counts).
// Only keys dispatchOnce wrote (`<account>:<key>`) are listed; other writers of outbound_intents
// (the Meta catalogue sync) reconcile their own.
//
// An admin checks the chat (or WhatsApp Manager) and picks one:
//   - was_sent: the intent becomes 'accepted', so nothing sends it again, and the module's own
//     record is resolved through the module's function (order and appointment messages, store
//     event messages, campaign recipients, a contact sent to a CRM). A step of an abandoned cart series, reminder 2 or 3 of a store checkout and
//     a browse reminder are settled by their job, queued once more, and so is a later change sent to a CRM (left-b), the
//     auto-reply to a Meta lead (ie-d, `ad-lead:<lead>`) and the one to an IndiaMART enquiry (ie-g, `indiamart-lead:<enquiry>`),
//     both listed under 'other', the row of an ad lead in a Google Sheet (backlog 55, `lead-sheet:<lead>`), and the "ticket solved" message (v2.2-e, `ticket-solved:<ticket>:<change>`). So are a win-back and the one cart reminder, only while
//     SHOP_AUTOMATION_RESULTS_ENABLED is on.
//   - send_again: the uncertain intent is retired (its key gets a '#reviewed:<id>' suffix and it
//     becomes 'failed'), which frees the key, and the job that claimed it is queued once more
//     (a copy, unless that job is still pending or running); the job's next dispatchOnce claims
//     the key afresh and sends once. A send that ran outside a job has nothing to queue: the
//     intent is retired and staff send again from the chat. The row of an ad lead waits for it (too_soon): for
//     STUCK_DISPATCHING_MINUTES after the call Google may still finish it. A campaign recipient goes back to
//     its campaign's "Retry failed", which re-claims a failed intent. An Instagram comment action is
//     only marked not sent: its key stays taken, so its job can never run it a second time. So is a message of a flow
//     that a job for many people started (servesMany): that job would go over everybody again, never repeat this step. So is an
//     Instagram post (v3.3-d) or its first comment (v3.3-e); "was sent" queues the job that settles it, and so does "not sent" for a first comment.
// An inbox or public API template on Meta's marketing route (`inbox-template:<conversation>:...`) and a campaign
// test send on it (`campaign-test:<template>:...`) ran outside a job (fix-f): "send again" only retires the
// intent, and staff send again from the chat or the campaign screen.
// The intent row is locked (FOR UPDATE) and re-checked, so a second click or a concurrent one
// finds it no longer open: one send at most. Every resolution writes an audit_logs row.
// Rows carry ids, a kind, a reason code, the contact's name and times; never message text.
import { Prisma } from '@prisma/client';

import { resolveMessage } from '@/lib/appointments/listing';
import { AppointmentError } from '@/lib/appointments/types';
import { reconcileBroadcastRecipients, ReconcileError } from '@/lib/broadcasts/reconcile';
import { shopAutomationResultsEnabled } from '@/lib/commerce/automation-results';
import { queueConfirmedCodQuestionTx } from '@/lib/commerce/cod-followup-rules';
import { queueConfirmedCartReminderTx, queueConfirmedCartStepTx } from '@/lib/commerce/cart-followups';
import { queueConfirmedBrowseReminderTx } from '@/lib/commerce/browse-reminder';
import { AttentionError, resolveCommerceEventTx } from '@/lib/commerce/event-attention';
import { queueConfirmedFollowupTx } from '@/lib/commerce/event-followups';
import { COMMERCE_EVENT_JOB } from '@/lib/commerce/event-rules';
import { queueConfirmedWinbackTx } from '@/lib/commerce/winback';
import { queueConfirmedPickTx } from '@/lib/commerce/product-pick-message';
import { queueConfirmedSolvedNoticeTx } from '@/lib/customer-tickets/outbox';
import { queueFirstCommentTx, queueReviewedPostTx } from '@/lib/instagram/jobs';
import { queueConfirmedIndiamartFollowupTx } from '@/lib/integrations/indiamart/followup-queue';
import { queueConfirmedLeadFollowupTx } from '@/lib/meta-ads/lead-followup-queue';
import { queueConfirmedLeadSheetTx } from '@/lib/meta-ads/lead-sheet-queue';
import { queueConfirmedCodPrepaidOfferTx } from '@/lib/payments/cod-prepaid-rules';
import { queueConfirmedLinkReminderTx } from '@/lib/payments/link-reminder-queue';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { crmBackfillEnabled } from '@/lib/integrations/crm/config';
import { queueCrmSyncTx } from '@/lib/integrations/crm/sync-queue';

export const NEEDS_REVIEW_KINDS = ['order', 'appointment', 'store_event', 'flow', 'rule', 'campaign', 'scheduled_reply', 'instagram_comment', 'instagram_post', 'crm', 'sms', 'shopify_cancel', 'email', 'lead_sheet', 'other'] as const;
export type NeedsReviewKind = (typeof NEEDS_REVIEW_KINDS)[number];
export const NEEDS_REVIEW_ACTIONS = ['was_sent', 'send_again'] as const;
export type NeedsReviewAction = (typeof NEEDS_REVIEW_ACTIONS)[number];

export const NEEDS_REVIEW_PAGE_SIZE = 25;
export const NEEDS_REVIEW_PAGE_MAX = 50;
/** A 'dispatching' intent untouched this long is stuck (crm_ops_stuck_dispatching uses the same). */
export const STUCK_DISPATCHING_MINUTES = 10;

export const isNeedsReviewKind = (value: unknown): value is NeedsReviewKind =>
  typeof value === 'string' && (NEEDS_REVIEW_KINDS as readonly string[]).includes(value);
export const isNeedsReviewAction = (value: unknown): value is NeedsReviewAction =>
  typeof value === 'string' && (NEEDS_REVIEW_ACTIONS as readonly string[]).includes(value);

export interface NeedsReviewItem {
  id: string;
  kind: NeedsReviewKind;
  /** outcome_unknown: the provider's answer was lost; stuck_sending: the send never finished. */
  reason: 'outcome_unknown' | 'stuck_sending';
  contact: { id: string; name: string | null } | null;
  conversation_id: string | null;
  /** The order of a cancel in Shopify; no other kind has it. */
  order_id?: string;
  created_at: string;
  /** Whether "send again" can queue the job that owns it (false: staff send it from the chat). */
  can_send_again: boolean;
}

export interface NeedsReviewPage {
  items: NeedsReviewItem[];
  total: number;
  page: number;
  page_size: number;
}

export class NeedsReviewError extends Error {
  constructor(readonly code: 'not_found' | 'not_open' | 'too_soon', readonly status: 404 | 409) {
    super(code);
    this.name = 'NeedsReviewError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SQL = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
// An account id is 36 characters; dispatchOnce keys are '<account>:<key>' (37 characters of prefix),
// so the key starts at character 38 (the SQL below uses these literals).
/** An AI agent's hand-over message (v1.5-c), or its reply with buttons, a list or an allowed message (v1.5-d), or its reply or holding message on Messenger (v2.3-g), keyed by Meta's id of the customer message. */
const isAiSend = (key: string) => /^ai-(?:handoff|reply|hold):/.test(key);
/** The message after a missed call (left-a), `missed-call:<call id>`: sent only within 30 minutes of the call, so a later run would send nothing. */
const isMissedCallSend = (key: string) => key.startsWith('missed-call:');
/** A message or reply the API sent with a confirmation (backlog 290): its client may repeat the call, so a free key would send it a second time. */
const isConfirmedApiSend = (key: string) => key.startsWith('api_confirm:');
/** Its key stays taken and nothing is queued: staff write from the chat. */
const answeredFromChat = (key: string) => isAiSend(key) || isMissedCallSend(key) || isConfirmedApiSend(key);
/** "Not sent" never frees the key of these kinds. */
const keepsKey = (kind: NeedsReviewKind) => kind === 'instagram_comment' || kind === 'instagram_post' || kind === 'shopify_cancel';
const STUCK_INTERVAL = Prisma.raw(`interval '${STUCK_DISPATCHING_MINUTES} minutes'`);

export interface ParsedReviewKey {
  kind: NeedsReviewKind;
  /** The key's first id (order, appointment, store event, flow run, campaign, scheduled reply). */
  ref1: string | null;
  /** The key's second id (campaign recipient row; contact for a contact-event rule). */
  ref2: string | null;
  /** order message kind or appointment message kind. */
  subKind: string | null;
  /** appointment version. */
  version: number | null;
}

/** What a dispatchOnce key (without the account prefix) belongs to. Mirrors KIND_SQL below. */
export function parseReviewKey(key: string): ParsedReviewKey {
  const parts = key.split(':');
  const id = (value: string | undefined) => (value && UUID_RE.test(value) ? value.toLowerCase() : null);
  const base = { ref1: id(parts[1]), ref2: id(parts[2]), subKind: null, version: null };
  const head = parts[0];
  if (head === 'order') return { ...base, kind: 'order', subKind: parts[2] ?? null, ref2: null };
  if (/^appt-(rem|ntf|fbk|rbk)$/.test(head)) {
    const version = /^v(\d{1,9})$/.exec(parts[2] ?? '');
    const subKind = head === 'appt-fbk' ? 'feedback' : head === 'appt-rbk' ? 'rebook' : parts[3] ?? null;
    return { ...base, kind: 'appointment', ref2: null, subKind, version: version ? Number(version[1]) : null };
  }
  // shopify-cancel:<order>:<request> (B02 329 c): settled by its check job; it stays open only when Shopify never answered.
  if (head === 'shopify-cancel') return { ...base, kind: 'shopify_cancel', ref2: null };
  if (head === 'commerce') return { ...base, kind: 'store_event' };
  if (head === 'flow' || head === 'flow-api') return { ...base, kind: 'flow' };
  if (head === 'automation') return { ...base, kind: 'rule' };
  // contact-event:<automation>:<contact>:<event>
  if (head === 'contact-event') return { ...base, kind: 'rule' };
  if (head === 'broadcast') return { ...base, kind: 'campaign' };
  if (head === 'scheduled-reply') return { ...base, kind: 'scheduled_reply' };
  // ig-first-comment:<post> (v3.3-e): the first comment under a post made here.
  if (head === 'ig-comment-action' || head === 'ig-first-comment') return { ...base, kind: 'instagram_comment' };
  // ig-post:<post>:<attempt> (v3.3-d)
  if (head === 'ig-post') return { ...base, kind: 'instagram_post' };
  // crm:<connection>:<contact>:<sync kind> (v2.1-d)
  if (head === 'crm') return { ...base, kind: 'crm', subKind: parts[3] ?? null };
  // lead-sheet:<lead> (backlog 55): one ad lead's row in a Google Sheet. Its job looks for the row before it adds one.
  if (head === 'lead-sheet') return { ...base, kind: 'lead_sheet' };
  // sms:<sms_messages id> (v2.3-a)
  if (head === 'sms') return { ...base, kind: 'sms' };
  // fallback:<message_fallbacks id>:email (v2.3-e): the hourly sweep of the backups tells its step.
  if (head === 'fallback' && parts[2] === 'email') return { ...base, kind: 'email', ref2: null };
  // fallback:<message_fallbacks id>:sms (v2.3-d): its SMS row is found by the whole key.
  if (head === 'fallback') return { ...base, kind: 'sms', ref1: null };
  return { ...base, kind: 'other' };
}

const KIND_SQL = Prisma.sql`CASE
    WHEN t.head = 'order' THEN 'order'
    WHEN t.head = 'shopify-cancel' THEN 'shopify_cancel'
    WHEN t.head IN ('appt-rem','appt-ntf','appt-fbk','appt-rbk') THEN 'appointment'
    WHEN t.head = 'commerce' THEN 'store_event'
    WHEN t.head IN ('flow','flow-api') THEN 'flow'
    WHEN t.head IN ('automation','contact-event') THEN 'rule'
    WHEN t.head = 'broadcast' THEN 'campaign'
    WHEN t.head = 'scheduled-reply' THEN 'scheduled_reply'
    WHEN t.head IN ('ig-comment-action','ig-first-comment') THEN 'instagram_comment'
    WHEN t.head = 'ig-post' THEN 'instagram_post'
    WHEN t.head = 'crm' THEN 'crm'
    WHEN t.head = 'lead-sheet' THEN 'lead_sheet'
    WHEN t.head = 'fallback' AND t.part3 = 'email' THEN 'email'
    WHEN t.head IN ('sms','fallback') THEN 'sms'
    ELSE 'other' END`;

/** The intent alias i is open for review, in this workspace. */
function openIntent(accountId: string): Prisma.Sql {
  return Prisma.sql`i.account_id = ${accountId}::uuid
    AND left(i.idempotency_key, 37) = ${`${accountId}:`}
    AND i.status IN ('unknown','dispatching')
    AND (i.status = 'unknown' OR (i.updated_at < now() - ${STUCK_INTERVAL}
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = i.job_id AND j.status = 'running' AND j.lease_until > now())))`;
}

/**
 * The open intents with their kind, ids and links; filtered and without rows another screen already resolved. Requests
 * to end or decline a call are not messages and are final by design, so they are left out.
 */
function reviewRows(accountId: string, kind: NeedsReviewKind | null): Prisma.Sql {
  const ref = (n: 2 | 3) => Prisma.sql`CASE WHEN split_part(b.k, ':', ${Prisma.raw(String(n))}) ~* ${UUID_SQL} THEN split_part(b.k, ':', ${Prisma.raw(String(n))})::uuid END`;
  return Prisma.sql`
    WITH b AS (
      SELECT i.id, i.status, i.created_at, i.job_id, i.conversation_id AS chat_id, i.contact_id AS customer_id, substr(i.idempotency_key, 38) AS k
      FROM outbound_intents i WHERE ${openIntent(accountId)}
    ), t AS (
      SELECT b.*, split_part(b.k, ':', 1) AS head, ${ref(2)} AS ref1, ${ref(3)} AS ref2,
        split_part(b.k, ':', 3) AS part3, split_part(b.k, ':', 4) AS part4
      FROM b
    ), r AS (
      SELECT t.*, ${KIND_SQL} AS kind FROM t WHERE t.head NOT IN ('call-hours-reject','call-orphan-terminate')
    )
    SELECT r.id::text AS id, r.kind, r.status, r.created_at, r.k, r.job_id,
      CASE WHEN r.kind = 'shopify_cancel' THEN o.id::text END AS order_id,
      c.id::text AS contact_id, c.name AS contact_name,
      COALESCE(o.conversation_id, a.conversation_id, f.conversation_id, s.conversation_id, h.conversation_id, wc.conversation_id, wv.id, cc.id, ic.id, pl.conversation_id, tv.id, xv.id)::text AS conversation_id
    FROM r
    LEFT JOIN orders o ON r.kind IN ('order','shopify_cancel') AND o.account_id = ${accountId}::uuid AND o.id = r.ref1
    LEFT JOIN appointments a ON r.kind = 'appointment' AND a.account_id = ${accountId}::uuid AND a.id = r.ref1
    LEFT JOIN commerce_events e ON r.kind = 'store_event' AND e.account_id = ${accountId}::uuid AND e.id = r.ref1
    LEFT JOIN flow_runs f ON r.kind = 'flow' AND f.account_id = ${accountId}::uuid AND f.id = r.ref1
    LEFT JOIN broadcast_recipients br ON r.kind = 'campaign' AND br.account_id = ${accountId}::uuid AND br.id = r.ref2
    LEFT JOIN scheduled_replies s ON r.kind = 'scheduled_reply' AND s.account_id = ${accountId}::uuid AND s.id = r.ref1
    LEFT JOIN LATERAL (SELECT hc.id AS conversation_id, hc.contact_id FROM messages hm
      JOIN conversations hc ON hc.account_id = hm.account_id AND hc.id = hm.conversation_id
      WHERE r.head IN ('ai-handoff','ai-reply') AND hm.account_id = ${accountId}::uuid AND hm.message_id = substr(r.k, length(r.head) + 2)
        AND hm.sender_type = 'customer' LIMIT 1) h ON true
    -- v2.1-j: a CRM call activity's key holds the call id, not the contact id. left-a: so does a missed-call message's.
    LEFT JOIN whatsapp_calls wc ON wc.account_id = ${accountId}::uuid
      AND wc.id = CASE WHEN r.head = 'missed-call' THEN r.ref1 WHEN r.head = 'crm' AND r.part4 = 'call_log' THEN r.ref2 END
    -- A call not linked to a chat: the contact's oldest one on that number, the one the message went to.
    LEFT JOIN LATERAL (SELECT v.id FROM conversations v
      WHERE r.head = 'missed-call' AND wc.conversation_id IS NULL AND v.account_id = ${accountId}::uuid AND v.contact_id = wc.contact_id
        AND v.whatsapp_config_id = wc.whatsapp_config_id AND v.channel = 'whatsapp'
      ORDER BY v.created_at ASC NULLS LAST, v.id LIMIT 1) wv ON true
    -- v2.1-i: a CRM chat note's or summary's key holds the message id. A04: so does a holding reply's (the customer's message).
    LEFT JOIN messages cm ON cm.account_id = ${accountId}::uuid
      AND cm.id = CASE WHEN r.head = 'crm' AND r.part4 IN ('chat_log','ai_summary') THEN r.ref2 WHEN r.head = 'wait-reply' THEN r.ref1 END
    LEFT JOIN conversations cc ON cc.account_id = cm.account_id AND cc.id = cm.conversation_id
    -- v3.4-e: a value the AI proposed for the CRM: the key holds the proposal's id.
    LEFT JOIN ai_crm_proposals acp ON r.head = 'crm' AND r.part4 = 'ai_update' AND acp.account_id = ${accountId}::uuid AND acp.id = r.ref2
    LEFT JOIN conversations ic ON r.head = 'inbox-template' AND ic.account_id = ${accountId}::uuid AND ic.id = r.ref1
    LEFT JOIN meta_leads ml ON r.head IN ('ad-lead','lead-sheet') AND ml.account_id = ${accountId}::uuid AND ml.id = r.ref1
    LEFT JOIN indiamart_leads il ON r.head = 'indiamart-lead' AND il.account_id = ${accountId}::uuid AND il.id = r.ref1
    -- ie-f: a payment reminder's key holds the payment link id.
    LEFT JOIN payment_links pl ON r.head = 'payment_reminder' AND pl.account_id = ${accountId}::uuid AND pl.id = r.ref1
    -- v2.2-e: the "ticket solved" message's key holds the ticket and its history row; the chat may be gone.
    LEFT JOIN ticket_customer_notices tn ON r.head = 'ticket-solved' AND tn.account_id = ${accountId}::uuid AND tn.ticket_id = r.ref1 AND tn.event_id = r.ref2
    LEFT JOIN conversations tv ON tv.account_id = tn.account_id AND tv.id = tn.conversation_id
    -- A01 225: the messages (or the chat) the key names were removed; the job noted the chat and the contact on the intent.
    LEFT JOIN conversations xv ON xv.account_id = ${accountId}::uuid AND xv.id = r.chat_id
    LEFT JOIN tickets tk ON tk.account_id = tn.account_id AND tk.id = tn.ticket_id
    LEFT JOIN sms_messages sm ON sm.account_id = ${accountId}::uuid AND ((r.head = 'sms' AND sm.id = r.ref1) OR (r.head = 'fallback' AND sm.intent_key = r.k))
    LEFT JOIN message_fallbacks fbk ON r.kind = 'email' AND fbk.account_id = ${accountId}::uuid AND fbk.id = r.ref1
    LEFT JOIN contacts c ON c.account_id = ${accountId}::uuid AND c.id = COALESCE(o.contact_id, a.contact_id, e.contact_id,
      f.contact_id, br.contact_id, h.contact_id, wc.contact_id, cc.contact_id, ic.contact_id, ml.contact_id, il.contact_id, pl.contact_id, tv.contact_id, tk.contact_id, sm.contact_id, fbk.contact_id, xv.contact_id, acp.contact_id, r.customer_id, CASE WHEN r.head IN ('contact-event','crm') THEN r.ref2 WHEN r.head = 'product_pick' THEN r.ref1 END)
    WHERE (${kind}::text IS NULL OR r.kind = ${kind}::text)
      -- v2.3-a: a signed delivery report settled the SMS; the intent row stays as it is.
      AND NOT (r.kind = 'sms' AND COALESCE(sm.status IN ('accepted','delivered','failed'), false))
      -- v2.3-b: the same for an SMS of a campaign: the report settled the person, who is no longer unclear.
      AND NOT (r.kind = 'campaign' AND r.part4 = 'sms' AND br.outcome_uncertain_at IS NULL AND COALESCE(br.status IN ('sent','delivered','failed'), false))
      -- v2.3-b: the same for an SMS a flow sent.
      AND NOT (r.head = 'flow' AND EXISTS (SELECT 1 FROM sms_messages fm WHERE fm.account_id = ${accountId}::uuid AND fm.intent_key = r.k
        AND fm.status IN ('accepted','delivered','failed')))
      -- v2.3-c: a buyer's code by SMS. Nobody can act on it: it is worthless after ten minutes, the buyer asked for a new one, and the SMS log keeps the outcome.
      AND NOT (r.head = 'shop-otp' AND EXISTS (SELECT 1 FROM sms_messages om WHERE om.account_id = ${accountId}::uuid AND om.intent_key = r.k))
      -- v3.3-d: an Instagram post is asked about at Meta first; only one that needs a look, by its last attempt, waits for a person.
      AND NOT (r.kind = 'instagram_post' AND NOT EXISTS (SELECT 1 FROM instagram_scheduled_posts ip WHERE ip.account_id = ${accountId}::uuid
        AND ip.id = r.ref1 AND ip.status = 'needs_look' AND ip.publish_attempt::text = r.part3))
      AND NOT (r.kind = 'store_event' AND e.resolved_at IS NOT NULL)
      AND NOT (r.kind = 'order' AND EXISTS (SELECT 1 FROM order_messages m WHERE m.account_id = ${accountId}::uuid
        AND m.order_id = r.ref1 AND m.kind = r.part3 AND m.resolved_at IS NOT NULL))
      AND NOT (r.kind = 'appointment' AND EXISTS (SELECT 1 FROM appointment_messages m WHERE m.account_id = ${accountId}::uuid
        AND m.appointment_id = r.ref1 AND m.resolved_at IS NOT NULL
        AND m.version::text = substring(r.part3 from '^v([0-9]+)$')
        AND m.kind = CASE r.head WHEN 'appt-fbk' THEN 'feedback' WHEN 'appt-rbk' THEN 'rebook' ELSE r.part4 END))`;
}

type ListRow = {
  id: string; kind: NeedsReviewKind; status: string; created_at: Date; k: string; job_id: string | null;
  contact_id: string | null; contact_name: string | null; conversation_id: string | null; order_id: string | null; queueable: boolean;
};

/**
 * Job `j` serves many people, and the intent `key` is one message of a flow it ran for one of them: queued again it would go over everybody (a
 * campaign's "Retry failed") and never repeat that message, so "send again" is not offered. Staff write from the chat or replay the run.
 */
const servesMany = (key: Prisma.Sql) => Prisma.sql`((j.type = 'broadcast.dispatch' AND ${key} NOT LIKE 'broadcast:%')
  OR (j.type IN ('sequences.due','automation.schedule','flow.sweep','api.contacts_bulk') AND ${key} LIKE 'flow%'))`;

/** The job that claimed the intent and can send again (never one that servesMany, and not a test SMS whose typed number was erased, v2.3-a): recorded by dispatchOnce, or (older rows) a job whose dedupe key is the intent key. */
const OWNING_JOB = (accountId: string) => Prisma.sql`(SELECT j.id FROM jobs j WHERE j.tenant_id = ${accountId}::uuid
  AND (j.id = x.job_id OR (x.job_id IS NULL AND j.dedupe_key = x.k)) AND NOT (j.type = 'sms.send' AND j.payload->'erased' IS NOT NULL)
  AND NOT ${servesMany(Prisma.sql`x.k`)} LIMIT 1)`;

/** The job of an SMS a flow sent (v2.3-b): the flow's own job never sends it a second time, this one does. */
const FLOW_SMS_JOB = (accountId: string, key: Prisma.Sql) => Prisma.sql`(SELECT j.id FROM sms_messages fm JOIN jobs j ON j.tenant_id = fm.account_id AND j.dedupe_key = 'sms:' || fm.id
  WHERE fm.account_id = ${accountId}::uuid AND fm.source = 'flow' AND fm.intent_key = ${key})`;

/** A backup SMS (v2.3-d) or email (v2.3-e) that is over a day old or was stopped: its job would only end it, so nothing is offered or promised. */
const BACKUP_OVER = (accountId: string, key: Prisma.Sql) => Prisma.sql`(${key} LIKE 'fallback:%' AND NOT EXISTS (SELECT 1 FROM message_fallbacks fb WHERE fb.account_id = ${accountId}::uuid
  AND fb.id = CASE WHEN ${key} LIKE 'fallback:%' THEN split_part(${key}, ':', 2)::uuid END AND fb.state IN ('waiting','running') AND fb.expires_at > now()))`;

/** One page of the workspace's uncertain sends, newest first, with the total from the same filter. */
export async function listNeedsReview(ctx: TenantContext, options: { kind?: NeedsReviewKind | null; page?: number; pageSize?: number } = {}):
  Promise<NeedsReviewPage> {
  const kind = options.kind ?? null;
  const page = Math.max(0, Math.trunc(options.page ?? 0));
  const pageSize = Math.min(Math.max(1, Math.trunc(options.pageSize ?? NEEDS_REVIEW_PAGE_SIZE)), NEEDS_REVIEW_PAGE_MAX);
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<(ListRow & { total: number })[]>(Prisma.sql`
      WITH x AS (${reviewRows(ctx.accountId, kind)})
      SELECT x.*, COALESCE(${FLOW_SMS_JOB(ctx.accountId, Prisma.sql`x.k`)}, ${OWNING_JOB(ctx.accountId)}) IS NOT NULL AND NOT ${BACKUP_OVER(ctx.accountId, Prisma.sql`x.k`)} AS queueable, count(*) OVER ()::int AS total
      FROM x ORDER BY x.created_at DESC, x.id DESC LIMIT ${pageSize} OFFSET ${page * pageSize}`);
    // A name can be the customer's number: an admin by custom role may have to see numbers masked (v3.2-a).
    const mask = await loadPhoneMask(tx, ctx);
    let total = rows[0]?.total ?? 0;
    // A page past the end has no row to carry the total.
    if (!rows.length && page > 0) {
      const [counted] = await tx.$queryRaw<{ total: number }[]>(Prisma.sql`
        WITH x AS (${reviewRows(ctx.accountId, kind)}) SELECT count(*)::int AS total FROM x`);
      total = counted?.total ?? 0;
    }
    return {
      items: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        reason: row.status === 'unknown' ? 'outcome_unknown' : 'stuck_sending',
        contact: row.contact_id ? { id: row.contact_id, name: mask && row.contact_name ? maskPhonesInText(row.contact_name) : row.contact_name } : null,
        conversation_id: row.conversation_id,
        ...(row.order_id && { order_id: row.order_id }),
        created_at: new Date(row.created_at).toISOString(),
        // An AI message: its job had its one turn under the customer message's checkpoint, so it would send nothing.
        // A missed-call message: its job sends nothing once the call is 30 minutes old.
        can_send_again: row.kind === 'campaign'
          || (row.queueable && !keepsKey(row.kind) && !answeredFromChat(row.k)),
      })),
      total,
      page,
      page_size: pageSize,
    };
  });
}

/** How many sends need review (the Settings badge). */
export async function countNeedsReview(ctx: TenantContext): Promise<number> {
  return withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<{ total: number }[]>(Prisma.sql`
      WITH x AS (${reviewRows(ctx.accountId, null)}) SELECT count(*)::int AS total FROM x`);
    return row?.total ?? 0;
  });
}

/** Resolves the module's own record of a send that went out, through that module's function. */
async function resolveModuleRecord(tx: TenantTransaction, ctx: TenantContext & { userId: string }, key: ParsedReviewKey, intentId: string, intentKey: string): Promise<void> {
  const { accountId, userId } = ctx;
  // v2.3-b: an SMS of a flow or a store event has a row of its own. v2.3-d: so has a backup SMS; the hourly sweep tells its step.
  if (key.kind === 'flow' || key.kind === 'store_event' || key.kind === 'sms') await tx.$executeRaw`UPDATE sms_messages SET status = 'accepted', reason_code = NULL,
      accepted_at = COALESCE(accepted_at, now())
    WHERE account_id = ${accountId}::uuid AND source IN ('flow','store_rule','fallback') AND intent_key = ${intentKey} AND status IN ('queued','unclear')`;
  try {
    if (key.kind === 'order' && key.ref1 && key.subKind) {
      // order_messages has no resolve function; the admin_resolve policy allows exactly these columns.
      await tx.$executeRaw`UPDATE order_messages SET resolved_at = now(), resolved_by = ${userId}::uuid
        WHERE account_id = ${accountId}::uuid AND order_id = ${key.ref1}::uuid AND kind = ${key.subKind}
          AND resolved_at IS NULL AND status = 'outcome_unknown'`;
    } else if (key.kind === 'appointment' && key.ref1 && key.subKind && key.version !== null) {
      const [message] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM appointment_messages
        WHERE account_id = ${accountId}::uuid AND appointment_id = ${key.ref1}::uuid AND version = ${key.version}
          AND kind = ${key.subKind} AND resolved_at IS NULL AND status = 'outcome_unknown'`;
      if (message) await resolveMessage(tx, accountId, userId, message.id);
    } else if (key.kind === 'store_event' && key.ref1) {
      await resolveCommerceEventTx(tx, ctx, key.ref1, 'sent');
    } else if (key.kind === 'sms' && key.ref1) {
      await tx.$executeRaw`UPDATE sms_messages SET status = 'accepted', reason_code = NULL, accepted_at = COALESCE(accepted_at, now())
        WHERE account_id = ${accountId}::uuid AND id = ${key.ref1}::uuid AND status IN ('queued','unclear')`;
    } else if (key.kind === 'crm' && key.ref1 && key.ref2 && key.subKind) {
      await tx.$executeRaw`UPDATE crm_sync_log SET status = 'done', code = 'marked_sent', settled_at = now()
        WHERE account_id = ${accountId}::uuid AND connection_id = ${key.ref1}::uuid AND subject_id = ${key.ref2}::uuid
          AND kind = ${key.subKind} AND status <> 'done'`;
      // left-b: changes made while the update was unclear were held back. This job settles it and queues what still differs.
      // v3.4-e: this job marks the proposal as written; it sends nothing for an accepted intent, whatever the switch says.
      if (key.subKind === 'ai_update')
        await queueCrmSyncTx(tx, { accountId, connectionId: key.ref1, kind: 'ai_update', subjectId: key.ref2,
          dedupeKey: `crm:${key.ref1}:ai_update:${key.ref2}:reviewed:${intentId}` });
      if (key.subKind === 'contact_update' && crmBackfillEnabled())
        await queueCrmSyncTx(tx, { accountId, connectionId: key.ref1, kind: 'contact_update', subjectId: key.ref2,
          dedupeKey: `crm:${key.ref1}:contact_update:${key.ref2}:reviewed:${intentId}` });
    } else if (key.kind === 'instagram_post' && key.ref1) {
      await queueReviewedPostTx(tx, accountId, key.ref1, intentId);
    } else if (key.kind === 'campaign' && key.ref1 && key.ref2) {
      await reconcileBroadcastRecipients(tx, { accountId, userId, broadcastId: key.ref1, recipientIds: [key.ref2], resolution: 'sent' });
    }
  } catch (error) {
    // The module record is already resolved, or not in a resolvable state: the intent decides alone.
    if (error instanceof AppointmentError || error instanceof AttentionError || error instanceof ReconcileError) return;
    throw error;
  }
}

/**
 * Records an admin's decision on one uncertain send. Throws NeedsReviewError not_found (not in this
 * workspace), not_open (already resolved, or its job is sending right now) or too_soon (a sheet row Google may still add).
 */
export async function resolveNeedsReview(ctx: TenantContext & { userId: string }, id: string, action: NeedsReviewAction):
  Promise<{ id: string; action: NeedsReviewAction; requeued: boolean }> {
  if (!UUID_RE.test(id)) throw new NeedsReviewError('not_found', 404);
  const { accountId, userId } = ctx;
  return withTenant(ctx, async (tx) => {
    // The lock serialises a double click or two admins: the second sees the row no longer open.
    const [row] = await tx.$queryRaw<{ id: string; status: string; k: string; job_id: string | null; fresh: boolean }[]>(Prisma.sql`
      SELECT i.id::text AS id, i.status, substr(i.idempotency_key, 38) AS k, i.job_id::text AS job_id, i.updated_at > now() - ${STUCK_INTERVAL} AS fresh
      FROM outbound_intents i WHERE i.id = ${id}::uuid AND ${openIntent(accountId)} FOR UPDATE OF i`);
    if (!row) {
      const seen = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM outbound_intents WHERE account_id = ${accountId}::uuid AND id = ${id}::uuid`;
      throw seen.length ? new NeedsReviewError('not_open', 409) : new NeedsReviewError('not_found', 404);
    }
    const key = parseReviewKey(row.k);
    if (action === 'send_again' && key.kind === 'lead_sheet' && row.fresh) throw new NeedsReviewError('too_soon', 409);
    let requeued = false;
    // An SMS of a flow has a job of its own, which sends it again.
    const [{ shared }] = await tx.$queryRaw<{ shared: boolean }[]>(Prisma.sql`SELECT ${FLOW_SMS_JOB(accountId, Prisma.sql`${row.k}`)} IS NULL
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id = ${accountId}::uuid AND j.id = ${row.job_id}::uuid AND ${servesMany(Prisma.sql`${row.k}::text`)}) AS shared`);
    // v3.3-e: the admin role may not write the result on the post; either answer is stored by this job, which never sends.
    if (row.k.startsWith('ig-first-comment:') && key.ref1) await queueFirstCommentTx(tx, accountId, key.ref1, row.id);

    if (action === 'was_sent') {
      // result '{}' when none was stored: a later dispatchOnce on this key returns it instead of sending.
      await tx.$executeRaw`UPDATE outbound_intents SET status = 'accepted', result = COALESCE(result, '{}'::jsonb),
        last_error = 'Marked sent after review', updated_at = now() WHERE id = ${row.id}::uuid`;
      // Reminders 2 and 3 of a store checkout have a row of their own; the event itself is not what is unclear.
      if (!(await queueConfirmedFollowupTx(tx, accountId, row.k, row.id, COMMERCE_EVENT_JOB))) await resolveModuleRecord(tx, ctx, key, row.id, row.k);
      await queueConfirmedCartStepTx(tx, accountId, row.k, row.id);
      await queueConfirmedBrowseReminderTx(tx, accountId, row.k, row.id);
      await queueConfirmedPickTx(tx, accountId, row.k, row.id);
      await queueConfirmedLeadFollowupTx(tx, accountId, row.k, row.id);
      await queueConfirmedLeadSheetTx(tx, accountId, row.k, row.id);
      await queueConfirmedIndiamartFollowupTx(tx, accountId, row.k, row.id);
      await queueConfirmedCodPrepaidOfferTx(tx, accountId, row.k, row.id);
      await queueConfirmedCodQuestionTx(tx, accountId, row.k);
      await queueConfirmedLinkReminderTx(tx, accountId, row.k, row.id);
      await queueConfirmedSolvedNoticeTx(tx, accountId, row.k, row.id);
      // The results report (v1.4-k) reads the ledgers of these two as well, so there their rows must be settled too.
      if (shopAutomationResultsEnabled()) {
        await queueConfirmedCartReminderTx(tx, accountId, row.k, row.id);
        await queueConfirmedWinbackTx(tx, accountId, row.k, row.id);
      }
    } else if (key.kind === 'campaign') {
      // The campaign's "Retry failed" re-claims a failed intent (retryRejected) and sends it once.
      await tx.$executeRaw`UPDATE outbound_intents SET status = 'failed', last_error = 'Marked not sent after review',
        updated_at = now() WHERE id = ${row.id}::uuid`;
      if (key.ref1 && key.ref2) {
        await reconcileBroadcastRecipients(tx, { accountId, userId, broadcastId: key.ref1, recipientIds: [key.ref2], resolution: 'not_sent' })
          .catch((error) => { if (!(error instanceof ReconcileError)) throw error; });
      }
    } else if (keepsKey(key.kind) || answeredFromChat(row.k) || shared) {
      // A cancel in Shopify is never sent again from here: an admin asks anew on the order page.
      // An Instagram comment action (igp-d) runs once. Its key stays taken: a job still pending or running then
      // finds the intent 'failed', calls nothing and settles the action as unknown. The admin asks again in Moderate.
      // An Instagram post (v3.3-d) keeps its key too: only "try again" on the Posts page starts a new attempt, after asking Instagram.
      // An AI message or a missed-call message also keeps its key, so a replayed job never sends it: a person answers in the chat.
      // So does an API send with a confirmation: a repeat of the call then reads as unclear and sends nothing.
      await tx.$executeRaw`UPDATE outbound_intents SET status = 'failed', last_error = 'Marked not sent after review',
        updated_at = now() WHERE id = ${row.id}::uuid`;
    } else {
      // Retire the intent: its key is free, so the job's next dispatchOnce claims it and sends once.
      await tx.$executeRaw`UPDATE outbound_intents SET idempotency_key = idempotency_key || '#reviewed:' || id::text,
        status = 'failed', last_error = 'Cleared for another send after review', updated_at = now() WHERE id = ${row.id}::uuid`;
      const [smsJob] = await tx.$queryRaw<{ id: string | null }[]>(Prisma.sql`SELECT ${FLOW_SMS_JOB(accountId, Prisma.sql`${row.k}`)}::text AS id`);
      const jobId = smsJob?.id ?? row.job_id;
      const [job] = await tx.$queryRaw<{ id: string; type: string; payload: unknown; max_attempts: number; status: string; lane_key: string | null }[]>(Prisma.sql`
        SELECT j.id::text AS id, j.type, j.payload, j.max_attempts, j.status, j.lane_key FROM jobs j
        WHERE j.tenant_id = ${accountId}::uuid
          AND (j.id = ${jobId}::uuid OR (${jobId}::uuid IS NULL AND j.dedupe_key = ${row.k}))
        LIMIT 1`);
      if (job) {
        // v2.3-a: a test SMS whose typed number was erased sends nothing: its job only settles the row as skipped.
        requeued = !(job.type === 'sms.send' && (job.payload as { erased?: unknown } | null)?.erased);
        if (job.type === 'fallback.run') [{ requeued }] = await tx.$queryRaw<{ requeued: boolean }[]>(Prisma.sql`SELECT NOT ${BACKUP_OVER(accountId, Prisma.sql`${row.k}::text`)} AS requeued`);
        // A job still pending or running sends on its own next attempt; a finished one runs again as a copy.
        if (job.status !== 'pending' && job.status !== 'running') {
          // The copy keeps the conversation's lane key, so it still runs in order with that conversation's jobs.
          await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts, lane_key)
            VALUES(${job.type}, ${accountId}::uuid, ${JSON.stringify(job.payload)}::jsonb, ${`needs-review:${row.id}`}, ${job.max_attempts}, ${job.lane_key})
            ON CONFLICT (dedupe_key) DO NOTHING`;
        }
      }
    }

    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId}::uuid, ${`needs_review.${action}`}, ${row.id},
        ${JSON.stringify({ kind: key.kind, status: row.status, requeued })}::jsonb)`;
    return { id: row.id, action, requeued };
  });
}
