// The "needs review" list (standardisation batch 5, item 6): every send whose outcome is
// uncertain, in one place for admins.
//
// A send through dispatchOnce (src/lib/jobs/dispatch.ts) that timed out, lost its connection or
// got a 5xx leaves its outbound intent 'unknown'; one whose worker died mid-send stays
// 'dispatching'. Neither is ever re-sent automatically. Listed here:
//   - 'unknown' intents, and
//   - 'dispatching' intents untouched for 10 minutes whose job is not running on a live lease
//     (the same 10 minutes as crm_ops_stuck_dispatching, which the ops alert counts).
//   - ca2-b: actions of an AI call left 'started' for 10 minutes (voice_action_runs, kind voice_action). No send: either
//     choice only closes them.
//   - ca3-c: a call the AI makes that may or may not have gone out (voice-dial:<request>:<call>, kind voice_dial), once that call has
//     ended and its phone can neither ring nor talk any more. resolveVoiceDial() decides it and nothing else: its key is never freed and no job is queued again.
// Only keys dispatchOnce wrote (`<account>:<key>`) are listed; other writers of outbound_intents
// (the Meta catalogue sync) reconcile their own.
//
// An admin checks the chat (or WhatsApp Manager) and picks one:
//   - was_sent: the intent becomes 'accepted', so nothing sends it again, and the module's own
//     record is resolved through the module's function (order and appointment messages, store
//     event messages, campaign recipients, a contact sent to a CRM). A step of an abandoned cart series, reminder 2 or 3 of a store checkout and
//     a browse reminder are settled by their job, queued once more, and so is a later change sent to a CRM (left-b), the
//     auto-reply to a Meta lead (ie-d, `ad-lead:<lead>`) and the one to an IndiaMART enquiry (ie-g, `indiamart-lead:<enquiry>`),
//     both listed under 'other', and the "ticket solved" message (v2.2-e, `ticket-solved:<ticket>:<change>`). So are a win-back and the one cart reminder, only while
//     SHOP_AUTOMATION_RESULTS_ENABLED is on.
//   - send_again: the uncertain intent is retired (its key gets a '#reviewed:<id>' suffix and it
//     becomes 'failed'), which frees the key, and the job that claimed it is queued once more
//     (a copy, unless that job is still pending or running); the job's next dispatchOnce claims
//     the key afresh and sends once. A send that ran outside a job has nothing to queue: the
//     intent is retired and staff send again from the chat. A campaign recipient goes back to
//     its campaign's "Retry failed", which re-claims a failed intent. An Instagram comment action is
//     only marked not sent: its key stays taken, so its job can never run it a second time.
// An inbox or public API template on Meta's marketing route (`inbox-template:<conversation>:...`) and a campaign
// test send on it (`campaign-test:<template>:...`) ran outside a job (fix-f): "send again" only retires the
// intent, and staff send again from the chat or the campaign screen.
// The intent row is locked (FOR UPDATE) and re-checked, so a second click or a concurrent one
// finds it no longer open: one send at most. Every resolution writes an audit_logs row.
// Rows carry ids, a kind, a reason code, the contact's name and times; never message text.
import { Prisma } from '@prisma/client';

import { resolveMessage } from '@/lib/appointments/listing';
import { AppointmentError } from '@/lib/appointments/types';
import { areaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { can } from '@/lib/auth/permissions';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { reconcileBroadcastRecipients, ReconcileError } from '@/lib/broadcasts/reconcile';
import { shopAutomationResultsEnabled } from '@/lib/commerce/automation-results';
import { queueConfirmedCodQuestionTx } from '@/lib/commerce/cod-followup-rules';
import { queueConfirmedCartReminderTx, queueConfirmedCartStepTx } from '@/lib/commerce/cart-followups';
import { queueConfirmedBrowseReminderTx } from '@/lib/commerce/browse-reminder';
import { AttentionError, resolveCommerceEventTx } from '@/lib/commerce/event-attention';
import { queueConfirmedFollowupTx } from '@/lib/commerce/event-followups';
import { COMMERCE_EVENT_JOB } from '@/lib/commerce/event-rules';
import { queueConfirmedWinbackTx } from '@/lib/commerce/winback';
import { queueConfirmedSolvedNoticeTx } from '@/lib/customer-tickets/outbox';
import { queueConfirmedIndiamartFollowupTx } from '@/lib/integrations/indiamart/followup-queue';
import { queueConfirmedLeadFollowupTx } from '@/lib/meta-ads/lead-followup-queue';
import { queueConfirmedCodPrepaidOfferTx } from '@/lib/payments/cod-prepaid-rules';
import { queueConfirmedLinkReminderTx } from '@/lib/payments/link-reminder-queue';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { crmBackfillEnabled } from '@/lib/integrations/crm/config';
import { queueCrmSyncTx } from '@/lib/integrations/crm/sync-queue';
import { voiceCallVisibleSql } from '@/lib/voice/call-list';
import { lockCall } from '@/lib/voice/call-tokens';
import { voiceCaptureEnabled } from '@/lib/voice/flag';
import { DIAL_LADDER_SECONDS, moveRequest, neverAgain, phoneMayRing, settleDialTx } from '@/lib/voice/outbound-settle';

export const NEEDS_REVIEW_KINDS = ['order', 'appointment', 'store_event', 'flow', 'rule', 'campaign', 'scheduled_reply', 'instagram_comment', 'crm', 'voice_field', 'voice_action', 'voice_dial', 'other'] as const;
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
  /** outcome_unknown: the provider's answer was lost; stuck_sending: the send never finished; waiting_approval: a voice_field; unfinished: a voice_action; dial_unclear: a voice_dial. */
  reason: 'outcome_unknown' | 'stuck_sending' | 'waiting_approval' | 'unfinished' | 'dial_unclear';
  contact: { id: string; name: string | null } | null;
  conversation_id: string | null;
  created_at: string;
  /** Whether "send again" can queue the job that owns it (false: staff send it from the chat). For a voice_dial: whether that person can be called again (callableAgain). */
  can_send_again: boolean;
  /** An AI call: where a voice_field was heard (`id` is the captured field's), where the agent left an action unfinished (kind voice_action, `id` is the run's), or the call of a voice_dial. */
  call_id?: string;
  /** Only for kind voice_action: which action, a name of VOICE_CALL_ACTIONS. */
  voice_action?: string;
}

export interface NeedsReviewPage {
  items: NeedsReviewItem[];
  total: number;
  page: number;
  page_size: number;
}

export class NeedsReviewError extends Error {
  constructor(readonly code: 'not_found' | 'not_open' | 'not_yet', readonly status: 404 | 409) {
    super(code);
    this.name = 'NeedsReviewError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SQL = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
// An account id is 36 characters; dispatchOnce keys are '<account>:<key>' (37 characters of prefix),
// so the key starts at character 38 (the SQL below uses these literals).
/** An AI agent's hand-over message (v1.5-c), or its reply with buttons, a list or an allowed message (v1.5-d), keyed by Meta's id of the customer message. */
const isAiSend = (key: string) => key.startsWith('ai-handoff:') || key.startsWith('ai-reply:');
/** The message after a missed call (left-a), `missed-call:<call id>`: sent only within 30 minutes of the call, so a later run would send nothing. */
const isMissedCallSend = (key: string) => key.startsWith('missed-call:');
/** A WhatsApp text an AI agent sent during a call (ca2-b), `voice-action:<call id>:<step>`: it ran outside a job, and the call is over. */
const isCallActionSend = (key: string) => key.startsWith('voice-action:');
/** Its key stays taken and nothing is queued: staff write from the chat. */
const answeredFromChat = (key: string) => isAiSend(key) || isMissedCallSend(key) || isCallActionSend(key);
const STUCK_INTERVAL = Prisma.raw(`interval '${STUCK_DISPATCHING_MINUTES} minutes'`);
const CALL_VISIBLE = Prisma.raw(voiceCallVisibleSql('vc'));
/** voice_action_runs alias n. */
const UNFINISHED_RUN = Prisma.sql`n.state = 'started' AND n.updated_at < now() - ${STUCK_INTERVAL} AND NOT EXISTS (SELECT 1 FROM outbound_intents oi
  WHERE oi.account_id = n.account_id AND oi.idempotency_key = n.account_id::text || ':voice-action:' || n.call_id::text || ':' || n.step)`;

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
  if (head === 'commerce') return { ...base, kind: 'store_event' };
  if (head === 'flow' || head === 'flow-api') return { ...base, kind: 'flow' };
  if (head === 'automation') return { ...base, kind: 'rule' };
  // contact-event:<automation>:<contact>:<event>
  if (head === 'contact-event') return { ...base, kind: 'rule' };
  if (head === 'broadcast') return { ...base, kind: 'campaign' };
  if (head === 'scheduled-reply') return { ...base, kind: 'scheduled_reply' };
  if (head === 'ig-comment-action') return { ...base, kind: 'instagram_comment' };
  // crm:<connection>:<contact>:<sync kind> (v2.1-d)
  if (head === 'crm') return { ...base, kind: 'crm', subKind: parts[3] ?? null };
  // voice-dial:<request>:<call> (ca3-c)
  if (head === 'voice-dial') return { ...base, kind: 'voice_dial' };
  return { ...base, kind: 'other' };
}

const KIND_SQL = Prisma.sql`CASE
    WHEN t.head = 'order' THEN 'order'
    WHEN t.head IN ('appt-rem','appt-ntf','appt-fbk','appt-rbk') THEN 'appointment'
    WHEN t.head = 'commerce' THEN 'store_event'
    WHEN t.head IN ('flow','flow-api') THEN 'flow'
    WHEN t.head IN ('automation','contact-event') THEN 'rule'
    WHEN t.head = 'broadcast' THEN 'campaign'
    WHEN t.head = 'scheduled-reply' THEN 'scheduled_reply'
    WHEN t.head = 'ig-comment-action' THEN 'instagram_comment'
    WHEN t.head = 'crm' THEN 'crm'
    WHEN t.head = 'voice-dial' THEN 'voice_dial'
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
function reviewRows(accountId: string, kind: NeedsReviewKind | null, voice: VoiceRows): Prisma.Sql {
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
    SELECT r.id::text AS id, r.kind, r.status, r.created_at,
      CASE WHEN r.kind = 'voice_dial' THEN 'voice-dial:' || CASE WHEN ${CALL_VISIBLE} THEN vc.id::text ELSE '' END ELSE r.k END AS k, r.job_id,
      c.id::text AS contact_id, c.name AS contact_name,
      COALESCE(o.conversation_id, a.conversation_id, f.conversation_id, s.conversation_id, h.conversation_id, wc.conversation_id, wv.id, cc.id, ic.id, pl.conversation_id, tv.id, xv.id, av.id, lc.conversation_id, vc.conversation_id)::text AS conversation_id
    FROM r
    LEFT JOIN orders o ON r.kind = 'order' AND o.account_id = ${accountId}::uuid AND o.id = r.ref1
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
    -- ca2-e: an AI phone call has the same key; its id is in the other table.
    LEFT JOIN voice_calls lc ON r.head = 'crm' AND r.part4 = 'call_log' AND lc.account_id = ${accountId}::uuid AND lc.id = r.ref2
    -- A call not linked to a chat: the contact's oldest one on that number, the one the message went to.
    LEFT JOIN LATERAL (SELECT v.id FROM conversations v
      WHERE r.head = 'missed-call' AND wc.conversation_id IS NULL AND v.account_id = ${accountId}::uuid AND v.contact_id = wc.contact_id
        AND v.whatsapp_config_id = wc.whatsapp_config_id AND v.channel = 'whatsapp'
      ORDER BY v.created_at ASC NULLS LAST, v.id LIMIT 1) wv ON true
    -- v2.1-i: a CRM chat note's or summary's key holds the message id.
    LEFT JOIN messages cm ON r.head = 'crm' AND r.part4 IN ('chat_log','ai_summary') AND cm.account_id = ${accountId}::uuid AND cm.id = r.ref2
    LEFT JOIN conversations cc ON cc.account_id = cm.account_id AND cc.id = cm.conversation_id
    LEFT JOIN conversations ic ON r.head = 'inbox-template' AND ic.account_id = ${accountId}::uuid AND ic.id = r.ref1
    LEFT JOIN meta_leads ml ON r.head = 'ad-lead' AND ml.account_id = ${accountId}::uuid AND ml.id = r.ref1
    LEFT JOIN indiamart_leads il ON r.head = 'indiamart-lead' AND il.account_id = ${accountId}::uuid AND il.id = r.ref1
    -- ie-f: a payment reminder's key holds the payment link id.
    LEFT JOIN payment_links pl ON r.head = 'payment_reminder' AND pl.account_id = ${accountId}::uuid AND pl.id = r.ref1
    -- v2.2-e: the "ticket solved" message's key holds the ticket and its history row; the chat may be gone.
    LEFT JOIN ticket_customer_notices tn ON r.head = 'ticket-solved' AND tn.account_id = ${accountId}::uuid AND tn.ticket_id = r.ref1 AND tn.event_id = r.ref2
    LEFT JOIN conversations tv ON tv.account_id = tn.account_id AND tv.id = tn.conversation_id
    -- A01 225: the messages (or the chat) the key names were removed; the job noted the chat and the contact on the intent.
    LEFT JOIN conversations xv ON xv.account_id = ${accountId}::uuid AND xv.id = r.chat_id
    LEFT JOIN tickets tk ON tk.account_id = tn.account_id AND tk.id = tn.ticket_id
    -- ca2-b: a text sent during an AI call. The chat is the call's own, else the contact's latest on WhatsApp, as voice/actions/run.ts chooses it.
    LEFT JOIN voice_calls ac ON r.head = 'voice-action' AND ac.account_id = ${accountId}::uuid AND ac.id = r.ref1
    LEFT JOIN LATERAL (SELECT v.id FROM conversations v WHERE v.account_id = ${accountId}::uuid AND v.contact_id = ac.contact_id AND v.channel = 'whatsapp'
      ORDER BY (v.id = ac.conversation_id) DESC NULLS LAST, v.last_message_at DESC NULLS LAST, v.id LIMIT 1) av ON true
    -- ca3-c: the call may be deleted since; only the worker may read the request.
    LEFT JOIN voice_calls vc ON r.kind = 'voice_dial' AND vc.account_id = ${accountId}::uuid AND vc.id = r.ref2
    LEFT JOIN contacts c ON c.account_id = ${accountId}::uuid AND c.id = COALESCE(o.contact_id, a.contact_id, e.contact_id,
      f.contact_id, br.contact_id, h.contact_id, wc.contact_id, cc.contact_id, ic.contact_id, ml.contact_id, il.contact_id, pl.contact_id, tv.contact_id, tk.contact_id, ac.contact_id, lc.contact_id, vc.contact_id, xv.contact_id, r.customer_id, CASE WHEN r.head IN ('contact-event','crm') THEN r.ref2 END)
    WHERE (${kind}::text IS NULL OR r.kind = ${kind}::text)
      AND NOT (r.kind = 'voice_dial' AND (NOT ${voice.dials} OR ${phoneMayRing('r')} OR (vc.id IS NOT NULL AND vc.ended_at IS NULL)))
      AND NOT (r.kind = 'store_event' AND e.resolved_at IS NOT NULL)
      AND NOT (r.kind = 'order' AND EXISTS (SELECT 1 FROM order_messages m WHERE m.account_id = ${accountId}::uuid
        AND m.order_id = r.ref1 AND m.kind = r.part3 AND m.resolved_at IS NOT NULL))
      AND NOT (r.kind = 'appointment' AND EXISTS (SELECT 1 FROM appointment_messages m WHERE m.account_id = ${accountId}::uuid
        AND m.appointment_id = r.ref1 AND m.resolved_at IS NOT NULL
        AND m.version::text = substring(r.part3 from '^v([0-9]+)$')
        AND m.kind = CASE r.head WHEN 'appt-fbk' THEN 'feedback' WHEN 'appt-rbk' THEN 'rebook' ELSE r.part4 END))
    ${voice.runs ? VOICE_RUN_ROWS(accountId) : Prisma.empty}
    ${voice.fields ? VOICE_FIELD_ROWS(accountId) : Prisma.empty}`;
}

/**
 * ca2-b: actions of an AI call that were never finished: the process died and the voice service did not ask again. A WhatsApp text
 * that has an intent is listed, or settled, by that. The key names the call only for a member who may open it.
 */
const VOICE_RUN_ROWS = (accountId: string) => Prisma.sql`UNION ALL
    SELECT n.id::text, 'voice_action', n.state, n.created_at, 'voice-run:' || CASE WHEN ${CALL_VISIBLE} THEN vc.id::text ELSE '' END || ':' || n.action, NULL::uuid, ct.id::text, ct.name,
      vc.conversation_id::text
    FROM voice_action_runs n
    JOIN voice_calls vc ON vc.account_id = n.account_id AND vc.id = n.call_id
    LEFT JOIN contacts ct ON ct.account_id = vc.account_id AND ct.id = vc.contact_id
    WHERE n.account_id = ${accountId}::uuid AND ${UNFINISHED_RUN}`;

/**
 * ca2-a: contact fields heard in AI calls that wait for staff. Not sends: they are approved or rejected at
 * /api/voice/captures/<id>, and resolveNeedsReview() does not find them. The same condition as WAITING in lib/voice/captures.ts.
 */
const VOICE_FIELD_ROWS = (accountId: string) => Prisma.sql`UNION ALL
    SELECT f.id::text, 'voice_field', f.state, f.created_at, 'voice-field:' || f.call_id::text, NULL::uuid, ct.id::text, ct.name, vc.conversation_id::text
    FROM voice_captured_fields f
    JOIN voice_calls vc ON vc.account_id = f.account_id AND vc.id = f.call_id
    JOIN contacts ct ON ct.account_id = vc.account_id AND ct.id = vc.contact_id
    WHERE f.account_id = ${accountId}::uuid AND f.state = 'proposed'
      AND (f.field NOT LIKE 'custom:%' OR EXISTS (SELECT 1 FROM custom_fields cf WHERE cf.account_id = f.account_id AND 'custom:' || cf.id::text = f.field))`;

/** This list belongs to chats, those rows to calls and contacts: only for a member who may open them there too. */
function voiceArea(ctx: ReviewMember): AccountRole | null {
  if (!ctx.role) return null;
  const member = { role: ctx.role, customRole: ctx.customRole };
  const calls = areaRole(member, 'calls');
  return calls !== null && hasMinRole(calls, 'agent') && areaRole(member, 'contacts') !== null ? calls : null;
}

async function voiceRowsShown(tx: TenantTransaction, ctx: ReviewMember, kind: NeedsReviewKind | null): Promise<VoiceRows> {
  const calls = voiceArea(ctx);
  return {
    dials: calls !== null,
    runs: calls !== null && (kind === null || kind === 'voice_action'),
    fields: calls !== null && voiceCaptureEnabled() && (kind === null || kind === 'voice_field')
      && await can(tx, { accountId: ctx.accountId, role: calls }, 'voice.review'),
  };
}

/** Which rows of AI calls this member gets. */
interface VoiceRows { fields: boolean; runs: boolean; dials: boolean }

/** `role` is the member's level of chats, the area of this list. */
type ReviewMember = TenantContext & Pick<RoleHolder, 'customRole'>;

type ListRow = {
  id: string; kind: NeedsReviewKind; status: string; created_at: Date; k: string; job_id: string | null;
  contact_id: string | null; contact_name: string | null; conversation_id: string | null; queueable: boolean;
};

/** The job that claimed the intent: recorded by dispatchOnce, or (older rows) a job whose dedupe key is the intent key. */
const OWNING_JOB = (accountId: string) => Prisma.sql`(SELECT j.id FROM jobs j WHERE j.tenant_id = ${accountId}::uuid
  AND (j.id = x.job_id OR (x.job_id IS NULL AND j.dedupe_key = x.k)) LIMIT 1)`;

/** One page of the workspace's uncertain sends, newest first, with the total from the same filter. */
export async function listNeedsReview(ctx: ReviewMember, options: { kind?: NeedsReviewKind | null; page?: number; pageSize?: number } = {}):
  Promise<NeedsReviewPage> {
  const kind = options.kind ?? null;
  const page = Math.max(0, Math.trunc(options.page ?? 0));
  const pageSize = Math.min(Math.max(1, Math.trunc(options.pageSize ?? NEEDS_REVIEW_PAGE_SIZE)), NEEDS_REVIEW_PAGE_MAX);
  let dials: string[] = [];
  const list: NeedsReviewPage = await withTenant(ctx, async (tx) => {
    const voice = await voiceRowsShown(tx, ctx, kind);
    const rows = await tx.$queryRaw<(ListRow & { total: number })[]>(Prisma.sql`
      WITH x AS (${reviewRows(ctx.accountId, kind, voice)})
      SELECT x.*, ${OWNING_JOB(ctx.accountId)} IS NOT NULL AS queueable, count(*) OVER ()::int AS total
      FROM x ORDER BY x.created_at DESC, x.id DESC LIMIT ${pageSize} OFFSET ${page * pageSize}`);
    let total = rows[0]?.total ?? 0;
    // A page past the end has no row to carry the total.
    if (!rows.length && page > 0) {
      const [counted] = await tx.$queryRaw<{ total: number }[]>(Prisma.sql`
        WITH x AS (${reviewRows(ctx.accountId, kind, voice)}) SELECT count(*)::int AS total FROM x`);
      total = counted?.total ?? 0;
    }
    dials = rows.filter((row) => row.kind === 'voice_dial').map((row) => row.id);
    return {
      items: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        reason: row.kind === 'voice_field' ? 'waiting_approval' : row.kind === 'voice_action' ? 'unfinished'
          : row.kind === 'voice_dial' ? 'dial_unclear' : row.status === 'unknown' ? 'outcome_unknown' : 'stuck_sending',
        contact: row.contact_id ? { id: row.contact_id, name: row.contact_name } : null,
        conversation_id: row.conversation_id,
        created_at: new Date(row.created_at).toISOString(),
        // An AI message: its job had its one turn under the customer message's checkpoint, so it would send nothing.
        // A missed-call message: its job sends nothing once the call is 30 minutes old.
        // A dial: callableAgain, below.
        can_send_again: row.kind === 'voice_dial' ? false : row.kind === 'campaign'
          || (row.queueable && row.kind !== 'instagram_comment' && !answeredFromChat(row.k)),
        ...(/^voice-(field|run|dial):[^:]/.test(row.k) ? { call_id: row.k.split(':')[1] } : {}),
        ...(row.kind === 'voice_action' ? { voice_action: row.k.split(':')[2] } : {}),
      })),
      total,
      page,
      page_size: pageSize,
    };
  });
  if (dials.length) {
    const callable = await callableAgain(ctx.accountId, dials);
    for (const item of list.items) if (callable.has(item.id)) item.can_send_again = true;
  }
  return list;
}

/** ca3-c: why "Call again" would lead to no call, as the code that its request ends with. Null: the person may be called again, if every other check allows it. */
async function noCallAgain(tx: TenantTransaction, accountId: string, request: { id: string; attempts: number; expired: boolean }): Promise<string | null> {
  if (request.expired) return 'expired';
  return request.attempts > DIAL_LADDER_SECONDS.length ? 'not_reached' : neverAgain(tx, accountId, request.id);
}

/** The dials whose person can be called again, by the rule of resolveVoiceDial. Without its contact a dial has no request any more, and without its call no answer can be seen. */
async function callableAgain(accountId: string, ids: string[]): Promise<Set<string>> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const requests = await tx.$queryRaw<{ item: string; id: string; attempts: number; expired: boolean }[]>`SELECT i.id::text AS item, r.id::text, r.attempts::int, r.expires_at <= now() AS expired
      FROM outbound_intents i JOIN voice_call_requests r ON r.account_id = i.account_id AND r.id::text = split_part(i.idempotency_key, ':', 3)
        AND r.call_id::text = split_part(i.idempotency_key, ':', 4) AND r.state IN ('calling', 'unclear')
      WHERE i.account_id = ${accountId}::uuid AND i.id = ANY(${ids}::uuid[])`;
    const callable = new Set<string>();
    for (const request of requests) if (await noCallAgain(tx, accountId, request) === null) callable.add(request.item);
    return callable;
  }, getWorkerPrisma());
}

/** How many sends need review (the Settings badge). */
export async function countNeedsReview(ctx: ReviewMember): Promise<number> {
  return withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<{ total: number }[]>(Prisma.sql`
      WITH x AS (${reviewRows(ctx.accountId, null, await voiceRowsShown(tx, ctx, null))}) SELECT count(*)::int AS total FROM x`);
    return row?.total ?? 0;
  });
}

/** Resolves the module's own record of a send that went out, through that module's function. */
async function resolveModuleRecord(tx: TenantTransaction, ctx: TenantContext & { userId: string }, key: ParsedReviewKey, intentId: string): Promise<void> {
  const { accountId, userId } = ctx;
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
    } else if (key.kind === 'crm' && key.ref1 && key.ref2 && key.subKind) {
      await tx.$executeRaw`UPDATE crm_sync_log SET status = 'done', code = 'marked_sent', settled_at = now()
        WHERE account_id = ${accountId}::uuid AND connection_id = ${key.ref1}::uuid AND subject_id = ${key.ref2}::uuid
          AND kind = ${key.subKind} AND status <> 'done'`;
      // left-b: changes made while the update was unclear were held back. This job settles it and queues what still differs.
      if (key.subKind === 'contact_update' && crmBackfillEnabled())
        await queueCrmSyncTx(tx, { accountId, connectionId: key.ref1, kind: 'contact_update', subjectId: key.ref2,
          dedupeKey: `crm:${key.ref1}:contact_update:${key.ref2}:reviewed:${intentId}` });
    } else if (key.kind === 'campaign' && key.ref1 && key.ref2) {
      await reconcileBroadcastRecipients(tx, { accountId, userId, broadcastId: key.ref1, recipientIds: [key.ref2], resolution: 'sent' });
    }
  } catch (error) {
    // The module record is already resolved, or not in a resolvable state: the intent decides alone.
    if (error instanceof AppointmentError || error instanceof AttentionError || error instanceof ReconcileError) return;
    throw error;
  }
}

/** ca2-b: closes an unfinished action of an AI call. Nothing is done again: the call is over. Only the worker writes these rows. */
async function resolveVoiceRun(accountId: string, userId: string, id: string, action: NeedsReviewAction): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [state, code] = action === 'was_sent' ? ['done', 'marked_done'] : ['refused', 'marked_not_done'];
    const [run] = await tx.$queryRaw<{ action: string }[]>(Prisma.sql`UPDATE voice_action_runs n
      SET state = ${state}, code = ${code}, busy_until = NULL, input_hash = NULL
      WHERE n.account_id = ${accountId}::uuid AND n.id = ${id}::uuid AND ${UNFINISHED_RUN} RETURNING n.action`);
    if (!run) return false;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId}::uuid, ${`needs_review.${action}`}, ${id}, ${JSON.stringify({ kind: 'voice_action', voice_action: run.action })}::jsonb)`;
    return true;
  }, getWorkerPrisma());
}

/**
 * ca3-c: decides whether a call the AI made went out. Null: `id` is no dial. "It went out" ends the request. "Call again" phones nobody: the request waits,
 * and its next dial passes every check again under a key of its own. The key of this dial stays taken, and four dials stay the limit. Either answer frees the
 * number, so there is none while the phone may still ring or talk: 'not_yet'. A request that can lead to no call ends as such. Only the worker may read
 * requests. Locks as outbound-settle.ts says: call, request, send record (SKIP LOCKED, because an erasure takes those first). With only the send record left
 * it is the one lock, so a second click waits for the first and is told that the item is closed.
 */
async function resolveVoiceDial(accountId: string, userId: string, id: string, action: NeedsReviewAction): Promise<{ requeued: boolean } | 'not_open' | 'not_yet' | null> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [seen] = await tx.$queryRaw<{ k: string }[]>`SELECT substr(idempotency_key, 38) AS k FROM outbound_intents
      WHERE account_id = ${accountId}::uuid AND id = ${id}::uuid`;
    const key = seen ? parseReviewKey(seen.k) : null;
    if (key?.kind !== 'voice_dial') return null;
    const refusal = async () => (await tx.$queryRaw<unknown[]>`SELECT 1 FROM outbound_intents WHERE id = ${id}::uuid AND status IN ('dispatching', 'unknown')`).length ? 'not_yet' : 'not_open';
    const call = key.ref2 ? await lockCall(tx, key.ref2) : null;
    if (call && !call.ended_at) return refusal();
    // What the call proves by now wins over any opinion, and closes the send record. A refusal is returned, not thrown, so that this is kept.
    if (call) await settleDialTx(tx, accountId, call.id);
    // Only while the request still waits for this very call: one that went on since is not this item's to change.
    const [request] = await tx.$queryRaw<{ id: string; state: string; attempts: number; expired: boolean }[]>`SELECT id::text, state, attempts::int, expires_at <= now() AS expired FROM voice_call_requests
      WHERE account_id = ${accountId}::uuid AND id = ${key.ref1}::uuid AND state IN ('calling', 'unclear')
        AND call_id IS NOT DISTINCT FROM ${call?.id ?? null}::uuid FOR UPDATE`;
    // The settling failed: the hourly clean-up repeats it first.
    if (request?.state === 'calling') return refusal();
    const [open] = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT i.status FROM outbound_intents i
      WHERE i.id = ${id}::uuid AND ${openIntent(accountId)} AND NOT ${phoneMayRing('i')} FOR UPDATE OF i ${call || request ? Prisma.sql`SKIP LOCKED` : Prisma.empty}`);
    if (!open) return refusal();

    const sent = action === 'was_sent';
    // Without the call nothing shows whether somebody answered it, so nobody is phoned again.
    const end = request && ((call ? await noCallAgain(tx, accountId, request) : 'no_word') ?? (sent ? 'marked_called' : null));
    await tx.$executeRaw`UPDATE outbound_intents SET status = ${sent ? 'accepted' : 'failed'}, result = CASE WHEN ${sent} THEN COALESCE(result, '{}'::jsonb) ELSE result END,
      last_error = ${sent ? 'Marked sent after review' : 'Marked not sent after review'}, updated_at = now() WHERE id = ${id}::uuid`;
    const again = end === null;
    if (request) await moveRequest(tx, accountId, request.id, again ? { state: 'waiting', seconds: 0 } : { state: end === 'expired' || end === 'call_gone' ? 'cancelled' : 'done' }, end ?? null);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId}::uuid, ${`needs_review.${action}`}, ${id}, ${JSON.stringify({ kind: 'voice_dial', status: open.status, requeued: again })}::jsonb)`;
    return { requeued: again };
  }, getWorkerPrisma());
}

/**
 * Records an admin's decision on one uncertain send. Throws NeedsReviewError not_found (not in this
 * workspace), not_open (already resolved) or not_yet (its job is sending right now, or a phone may still ring).
 */
export async function resolveNeedsReview(ctx: ReviewMember & { userId: string }, id: string, action: NeedsReviewAction):
  Promise<{ id: string; action: NeedsReviewAction; requeued: boolean }> {
  if (!UUID_RE.test(id)) throw new NeedsReviewError('not_found', 404);
  const { accountId, userId } = ctx;
  if (voiceArea(ctx)) {
    if (await resolveVoiceRun(accountId, userId, id, action)) return { id, action, requeued: false };
    const dial = await resolveVoiceDial(accountId, userId, id, action);
    if (typeof dial === 'string') throw new NeedsReviewError(dial, 409);
    if (dial) return { id, action, ...dial };
  }
  return withTenant(ctx, async (tx) => {
    // The lock serialises a double click or two admins: the second sees the row no longer open.
    const [row] = await tx.$queryRaw<{ id: string; status: string; k: string; job_id: string | null }[]>(Prisma.sql`
      SELECT i.id::text AS id, i.status, substr(i.idempotency_key, 38) AS k, i.job_id::text AS job_id
      FROM outbound_intents i WHERE i.id = ${id}::uuid AND ${openIntent(accountId)} FOR UPDATE OF i`);
    if (!row) {
      const [seen] = await tx.$queryRaw<{ open: boolean }[]>`SELECT status IN ('dispatching', 'unknown') AS open FROM outbound_intents
        WHERE account_id = ${accountId}::uuid AND id = ${id}::uuid AND split_part(idempotency_key, ':', 2) <> 'voice-dial'`;
      throw seen ? new NeedsReviewError(seen.open ? 'not_yet' : 'not_open', 409) : new NeedsReviewError('not_found', 404);
    }
    const key = parseReviewKey(row.k);
    // A dial never gets here for a member who may use calls, and is hidden from the others. What follows would free its key.
    if (key.kind === 'voice_dial') throw new NeedsReviewError('not_found', 404);
    let requeued = false;

    if (action === 'was_sent') {
      // result '{}' when none was stored: a later dispatchOnce on this key returns it instead of sending.
      await tx.$executeRaw`UPDATE outbound_intents SET status = 'accepted', result = COALESCE(result, '{}'::jsonb),
        last_error = 'Marked sent after review', updated_at = now() WHERE id = ${row.id}::uuid`;
      // Reminders 2 and 3 of a store checkout have a row of their own; the event itself is not what is unclear.
      if (!(await queueConfirmedFollowupTx(tx, accountId, row.k, row.id, COMMERCE_EVENT_JOB))) await resolveModuleRecord(tx, ctx, key, row.id);
      await queueConfirmedCartStepTx(tx, accountId, row.k, row.id);
      await queueConfirmedBrowseReminderTx(tx, accountId, row.k, row.id);
      await queueConfirmedLeadFollowupTx(tx, accountId, row.k, row.id);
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
    } else if (key.kind === 'instagram_comment' || answeredFromChat(row.k)) {
      // An Instagram comment action (igp-d) runs once. Its key stays taken: a job still pending or running then
      // finds the intent 'failed', calls nothing and settles the action as unknown. The admin asks again in Moderate.
      // An AI message or a missed-call message also keeps its key, so a replayed job never sends it: a person answers in the chat.
      await tx.$executeRaw`UPDATE outbound_intents SET status = 'failed', last_error = 'Marked not sent after review',
        updated_at = now() WHERE id = ${row.id}::uuid`;
    } else {
      // Retire the intent: its key is free, so the job's next dispatchOnce claims it and sends once.
      await tx.$executeRaw`UPDATE outbound_intents SET idempotency_key = idempotency_key || '#reviewed:' || id::text,
        status = 'failed', last_error = 'Cleared for another send after review', updated_at = now() WHERE id = ${row.id}::uuid`;
      const [job] = await tx.$queryRaw<{ id: string; type: string; payload: unknown; max_attempts: number; status: string; lane_key: string | null }[]>(Prisma.sql`
        SELECT j.id::text AS id, j.type, j.payload, j.max_attempts, j.status, j.lane_key FROM jobs j
        WHERE j.tenant_id = ${accountId}::uuid
          AND (j.id = ${row.job_id}::uuid OR (${row.job_id}::uuid IS NULL AND j.dedupe_key = ${row.k}))
        LIMIT 1`);
      if (job) {
        requeued = true;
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
