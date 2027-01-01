// Actions step (Stage 5): runs an ordered list of actions and sends nothing.
//
// Durability: the run keeps a cursor (run variable `_act:<node key>`, the
// number of finished actions) that is written after each action, so a retry
// or a replay of the step resumes at the action that failed and never repeats
// a finished one. Each action is also idempotent on its own where it can be
// (a tag that is already there, a field set to the same value). The one
// counting action, adding to a workspace field, commits its UPDATE and the
// cursor in one transaction. The cursor is removed once the list is done, so a
// later visit of the step (after a reply, in a loop) runs the list again.
//
// An action that cannot apply (a deleted tag, a secret workspace field, a flow
// that is not live) is skipped with a reason code; an infrastructure error is
// thrown, so the run stops and can be retried or replayed from the cursor.
// Nothing here logs customer content or values: only action types, indexes
// and reason codes.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { DataClient } from '@/lib/data/types';
import { addTag, ContactTagWriteError, removeTag } from '@/lib/actions/tags';
import { createDeal, dealThatStartedRun, moveDealStage } from '@/lib/actions/deals';
import { noticeAudience, notifyTeam } from '@/lib/actions/notify';
import { writeContactField } from '@/lib/contacts/field-write';
import { contactEventOptions } from '../contact-event-origin';
import { setChannelConsent } from '@/lib/contacts/channel-consent';
import { consentStatusV2Enabled, withConsentSource } from '@/lib/contacts/consent-events';
import { pauseAutomations, resumeAutomations } from '@/lib/inbox/automation-pause';
import { logConversion } from '@/lib/analytics/conversion-log';
import { writeWorkspaceAttribute } from '@/lib/workspace/attribute-write';
import { INSTAGRAM_LIMITS } from '@/lib/instagram/graph-limits';
import { stepsWithReplyId, titlesOfReplyId } from '../stage5-validation';
import type { Channel, ConversationChannel } from '@/lib/channels/capabilities';
import { MESSENGER_REFUSED_ACTIONS } from '../stage5-validation';
import { emailToolsEnabled } from '@/lib/integrations/email-tools/config';
import { queueEmailToolPushTx } from '@/lib/integrations/email-tools/queue';
import { checkoutOpenTx, issueAutoCouponTx } from '@/lib/commerce/coupons';
import { discountCodeMark } from '../discount-code-vars';
import { oneTimeCodesEnabled, readOneTimeCode } from '@/lib/flows/one-time-code-config';
import { flowTicketStepEnabled } from '@/lib/customer-tickets/flag';
import { openFlowTicketTx } from '@/lib/customer-tickets/from-flow';
import { flowTicketProblem } from '@/lib/customer-tickets/types';
import { logEvent } from '../engine/run';
import { FLOW_ACTION_TYPES, FLOW_STEP_LIMITS, PAUSE_MINUTES_CHOICES, type FlowAction, type FlowRunRow } from '../types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The run variable holding the flows a start_flow action queued; they start when this run ends. */
export const START_AFTER_VAR = '_start_after';

/** Contact fields a set_field action or "save answer to" may write (phone and email are checked for owners). */
export const SAVE_CONTACT_FIELDS = ['name', 'email', 'phone', 'company'] as const;

/** The cursor variable of a list of actions on a step (`suffix` tells the step's lists apart). */
export function cursorVar(nodeKey: string, suffix = ''): string {
  return `_act:${nodeKey}${suffix}`;
}

/** Finished actions stored for this list (0 when none or unreadable). */
export function storedCursor(vars: Readonly<Record<string, unknown>>, key: string, length: number): number {
  const raw = vars[key];
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= length ? raw : 0;
}

/** The flows a run queued to start when it ends (well-formed ids only, at most 10). */
export function queuedFlowStarts(vars: Readonly<Record<string, unknown>>): string[] {
  const raw = vars[START_AFTER_VAR];
  return Array.isArray(raw) ? [...new Set(raw.filter((id): id is string => typeof id === 'string' && UUID.test(id)))].slice(0, 10) : [];
}

/** The actions of a step that are well formed enough to run, in order. */
export function actionList(raw: unknown): FlowAction[] {
  const list = Array.isArray(raw) ? raw : [];
  return list.filter((a): a is FlowAction => Boolean(a) && typeof a === 'object'
    && (FLOW_ACTION_TYPES as readonly string[]).includes((a as { type?: unknown }).type as string))
    .slice(0, FLOW_STEP_LIMITS.actionsMax);
}

export type ContactWriteResult = 'written' | 'conflict' | 'not_writable';

/**
 * Writes a contact field (name, email, phone, company) or a custom field.
 * A phone or email that another contact of the workspace already has is not
 * written and never merges contacts ('conflict'). Values are never logged.
 */
export async function writeContactValue(db: DataClient, input: {
  accountId: string; contactId: string; target: 'contact_field' | 'custom_field'; key: string; value: string;
  /** P3 row 10a loop guard: the contact event the run was started by, passed on to the field_changed event. */
  eventId?: string;
}): Promise<ContactWriteResult> {
  const options = input.eventId ? { eventId: input.eventId } : {};
  if (input.target === 'custom_field') {
    if (!UUID.test(input.key)) return 'not_writable';
    return (await writeContactField(db, input.accountId, input.contactId, `custom:${input.key}`, input.value, options)) ? 'written' : 'not_writable';
  }
  if (!(SAVE_CONTACT_FIELDS as readonly string[]).includes(input.key)) return 'not_writable';
  if (input.key === 'phone') return fillContactPhone(input.accountId, input.contactId, input.value);
  if (input.key === 'email') {
    const owner = await withTenant({ accountId: input.accountId, role: 'owner' }, async (tx) => {
      const rows = input.key === 'email'
        ? await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text FROM contacts WHERE account_id=${input.accountId}::uuid
            AND id<>${input.contactId}::uuid AND lower(email)=lower(${input.value}) LIMIT 1`)
        : [];
      return rows[0]?.id ?? null;
    }, getWorkerPrisma());
    if (owner) return 'conflict';
  }
  return (await writeContactField(db, input.accountId, input.contactId, input.key, input.value, options)) ? 'written' : 'not_writable';
}

/** A phone number a flow may store: 8 to 15 digits, an optional leading +, spaces, dots, dashes and brackets ignored. */
export function flowPhoneDigits(value: string): string | null {
  const compact = value.trim().replace(/[\s().-]/g, '');
  return /^\+?[1-9]\d{7,14}$/.test(compact) ? compact.replace(/^\+/, '') : null;
}

/**
 * Fills the phone of a contact that has none (an Instagram contact). A
 * contact's existing number is its WhatsApp identity and is never replaced;
 * a number another contact of the workspace has is a conflict (nothing is
 * written, contacts are never merged). Runs on the worker connection.
 */
async function fillContactPhone(accountId: string, contactId: string, value: string): Promise<ContactWriteResult> {
  const digits = flowPhoneDigits(value);
  if (!digits) return 'not_writable';
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [owner] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text FROM contacts WHERE account_id=${accountId}::uuid
      AND id<>${contactId}::uuid AND phone_normalized=${digits} LIMIT 1`);
    if (owner) return 'conflict' as const;
    const [current] = await tx.$queryRaw<{ phone_normalized: string | null }[]>(Prisma.sql`SELECT phone_normalized FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`);
    if (!current) return 'not_writable' as const;
    if (current.phone_normalized) return current.phone_normalized === digits ? 'written' as const : 'not_writable' as const;
    // The unique (account, phone) index is the final guard against a concurrent writer.
    const updated = await tx.$executeRaw(Prisma.sql`UPDATE contacts SET phone=${digits}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND COALESCE(phone, '')=''
        AND NOT EXISTS (SELECT 1 FROM contacts o WHERE o.account_id=${accountId}::uuid AND o.id<>${contactId}::uuid AND o.phone_normalized=${digits})`);
    return updated > 0 ? 'written' as const : 'conflict' as const;
  }, getWorkerPrisma());
}

export interface ActionsContext {
  db: DataClient;
  run: FlowRunRow;
  nodeKey: string;
  channel: Exclude<ConversationChannel, 'webchat'>;
  /** The flow's name, the fixed text of a team notice. */
  flowName: string;
  /** Fills placeholders in a set_field value (the engine's interpolation, contact placeholders included). */
  interpolate: (text: string) => Promise<string>;
  /** Cursor suffix: '' for the Actions step, ':ok' for a question's actions on success. */
  cursorSuffix?: string;
  /** The run's graph: "Add to Mailchimp list" finds the one step that asks with its consent button. */
  nodes?: ReadonlyMap<string, { node_key: string; node_type: string; config: unknown }>;
}

export interface ActionSkip { index: number; type: string; reason: string }

export interface ActionsResult {
  /** Actions that could not apply, with a reason code (never a value). */
  skipped: ActionSkip[];
  /** Kinds of the actions that ran this time (not those a cursor skipped). */
  ran: string[];
  /** A pause_automations action ran: the run should stop sending. */
  paused: boolean;
}

type Outcome = { ok: true } | { ok: false; reason: string };
const ok: Outcome = { ok: true };
const skip = (reason: string): Outcome => ({ ok: false, reason });

const worker = <T,>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** Moves the cursor in the caller's transaction, only while the run is still active. */
async function writeCursor(tx: TenantTransaction, run: FlowRunRow, key: string, done: number | null): Promise<void> {
  await tx.$executeRaw(done === null
    ? Prisma.sql`UPDATE flow_runs SET vars = vars - ${key} WHERE account_id=${run.account_id}::uuid AND id=${run.id}::uuid AND status='active'`
    : Prisma.sql`UPDATE flow_runs SET vars = vars || jsonb_build_object(${key}::text, ${done}::int)
        WHERE account_id=${run.account_id}::uuid AND id=${run.id}::uuid AND status='active'`);
}

function setLocalCursor(run: FlowRunRow, key: string, done: number | null): void {
  const vars = { ...run.vars };
  if (done === null) delete vars[key];
  else vars[key] = done;
  run.vars = vars;
}

/**
 * Runs the list from the stored cursor. Returns what was skipped; throws on an
 * infrastructure error (the cursor keeps the finished actions).
 */
export async function runActions(ctx: ActionsContext, actions: readonly FlowAction[]): Promise<ActionsResult> {
  const { run } = ctx;
  const key = cursorVar(ctx.nodeKey, ctx.cursorSuffix);
  const start = storedCursor(run.vars, key, actions.length);
  const result: ActionsResult = { skipped: [], ran: [], paused: false };
  for (let index = start; index < actions.length; index += 1) {
    const action = actions[index];
    let outcome: Outcome;
    if (action.type === 'set_workspace_field') {
      // The UPDATE and the cursor commit together, so an addition is never counted twice.
      outcome = await worker(run.account_id, async (tx) => {
        const written = await writeWorkspaceAttribute(tx, run.account_id, { key: action.key, mode: action.mode, value: action.value });
        await writeCursor(tx, run, key, index + 1);
        return written === 'written' ? ok : skip(`workspace_field_${written}`);
      });
    } else if (action.type === 'create_discount_code' && ctx.channel !== 'messenger') {
      outcome = await createDiscountCode(run, action, discountCodeMark(run.flow_id, `${ctx.nodeKey}${ctx.cursorSuffix ?? ''}`, index), (tx) => writeCursor(tx, run, key, index + 1));
    } else if (action.type === 'create_ticket') {
      outcome = await createTicketFor(run, action, `${ctx.nodeKey}${ctx.cursorSuffix ?? ''}:${index}`, (tx) => writeCursor(tx, run, key, index + 1))
        // The run stops or is retried as after any failure; its log names the ticket that is missing.
        .catch(async (err) => { await logEvent(ctx.db, run.id, 'error', ctx.nodeKey, { reason: 'action_ticket_failed', action: action.type, index }); throw err; });
    } else {
      outcome = await runOne(ctx, action, index);
      await worker(run.account_id, (tx) => writeCursor(tx, run, key, index + 1));
    }
    setLocalCursor(run, key, index + 1);
    result.ran.push(action.type);
    if (!outcome.ok) result.skipped.push({ index, type: action.type, reason: outcome.reason });
    else if (action.type === 'pause_automations') result.paused = true;
  }
  await worker(run.account_id, (tx) => writeCursor(tx, run, key, null));
  setLocalCursor(run, key, null);
  return result;
}

/**
 * Backlog 341, "Create discount code": the code, the run variable it is stored in and the cursor commit together, under the
 * run's row lock, so a retry or a second worker finds the code made first. `marker` (a run variable) keeps the code of this
 * flow, step and position. A contact has at most one that has not ended, over all their runs: a repeated keyword sends it
 * again, and once it was used there is none until its end. Two runs at the same moment wait for each other on the lock.
 */
async function createDiscountCode(run: FlowRunRow, action: Extract<FlowAction, { type: 'create_discount_code' }>, marker: string,
  finish: (tx: TenantTransaction) => Promise<void>): Promise<Outcome> {
  const accountId = run.account_id;
  const setting = readOneTimeCode(action);
  const { outcome, stored, dead } = await worker<{ outcome: Outcome; stored?: Record<string, string>; dead?: string }>(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ saved: string | null; contact_id: string | null }[]>(Prisma.sql`SELECT vars->>${marker} AS saved, contact_id::text FROM flow_runs
      WHERE account_id=${accountId}::uuid AND id=${run.id}::uuid AND status='active' FOR UPDATE`);
    if (!row) return { outcome: skip('run_ended') };
    const refuse = async (reason: string) => {
      // The code this run had no longer works: later messages show the variable empty, as when none was made.
      if (row.saved && typeof action.var_key === 'string') await tx.$executeRaw(Prisma.sql`UPDATE flow_runs SET vars = vars - ${action.var_key}::text
        WHERE account_id=${accountId}::uuid AND id=${run.id}::uuid AND vars->>${action.var_key}=${row.saved}`);
      await finish(tx);
      return { outcome: skip(reason), ...(row.saved ? { dead: row.saved } : {}) };
    };
    if (!setting || typeof action.var_key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,99}$/.test(action.var_key)) return refuse('discount_code_invalid');
    // The contact was deleted meanwhile: nobody to give it to, and nothing to count it by.
    if (!row.contact_id) return refuse('discount_code_no_contact');
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`coupon-step:${accountId}:${row.contact_id}:${marker}`}, 0))`);
    // Read after the lock, so a code another run just made is seen. A released redemption (order given up) is not a use.
    const [last] = await tx.$queryRaw<{ code: string; used: boolean }[]>(Prisma.sql`SELECT c.code,
        EXISTS (SELECT 1 FROM coupon_redemptions d WHERE d.account_id=c.account_id AND d.coupon_id=c.id AND d.status<>'released') AS used
      FROM flow_runs r JOIN coupons c ON c.account_id=r.account_id AND c.code=r.vars->>${marker}
      WHERE r.account_id=${accountId}::uuid AND r.contact_id=${row.contact_id}::uuid AND c.auto_source='flow' AND c.ends_at > clock_timestamp()
      ORDER BY c.ends_at DESC LIMIT 1`);
    if (last?.used) return refuse('discount_code_used');
    if (!last || last.code !== row.saved) {
      if (!oneTimeCodesEnabled()) return refuse('discount_code_off');
      if (!(await checkoutOpenTx(tx, accountId))) return refuse('discount_code_shop_off');
    }
    const code = last?.code
      ?? (await issueAutoCouponTx(tx, accountId, { source: 'flow', percentBps: setting.percent * 100, hours: setting.hours })).code;
    const vars = { [marker]: code, [action.var_key]: code };
    await tx.$executeRaw(Prisma.sql`UPDATE flow_runs SET vars = vars || ${JSON.stringify(vars)}::jsonb WHERE account_id=${accountId}::uuid AND id=${run.id}::uuid`);
    await finish(tx);
    return { outcome: ok, stored: vars };
  });
  if (stored) run.vars = { ...run.vars, ...stored };
  else if (dead && run.vars[action.var_key] === dead) run.vars = Object.fromEntries(Object.entries(run.vars).filter(([key]) => key !== action.var_key));
  return outcome;
}

/**
 * Backlog 179, "Create ticket": the ticket and the cursor commit together, under the run's row lock. What makes a ticket the same
 * one (a sent form and contact, or this run and `place`) is in customer-tickets/from-flow.ts.
 */
async function createTicketFor(run: FlowRunRow, action: Extract<FlowAction, { type: 'create_ticket' }>, place: string,
  finish: (tx: TenantTransaction) => Promise<void>): Promise<Outcome> {
  const accountId = run.account_id;
  return worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; contact_id: string | null; conversation_id: string | null; response_id: string | null }[]>(Prisma.sql`
      SELECT id::text, contact_id::text, conversation_id::text, vars->>'event_response_id' AS response_id FROM flow_runs
      WHERE account_id=${accountId}::uuid AND id=${run.id}::uuid AND status='active' FOR UPDATE`);
    if (!row) return skip('run_ended');
    const opened = !flowTicketStepEnabled() ? 'off' : flowTicketProblem(action) ? 'invalid' : await openFlowTicketTx(tx, accountId, action, row, place);
    await finish(tx);
    return opened === 'opened' ? ok : skip(`ticket_${opened}`);
  });
}

/** How long after the customer's button tap the step may still record their opt-in. */
const CONSENT_TAP_MINUTES = 15;
/** Skips of the WhatsApp consent step after which the run must not go on as if the choice was saved. */
export const CONSENT_NOT_RECORDED: ReadonlySet<string> = new Set(['consent_needs_button_tap', 'consent_unavailable']);

/**
 * v1.1-i, the "Record consent" step on WhatsApp. An opt-in is recorded only when the customer's newest message in this
 * conversation is their own button or list tap on a message the bot sent since this run started (never the tap on a
 * campaign or template that started the run): the contact row is locked before that check, so a STOP that arrives at
 * the same time either is the newest message (nothing is recorded) or is applied after this. An opt-out saved after the
 * tap wins, also one from an import with an older date of its own (hence the history check). An opt-out needs no proof;
 * it only blocks more. The contact keeps no source (its column has no 'flow' value); the consent history says 'flow'.
 */
async function recordWhatsAppConsent({ run, channel }: ActionsContext, state: unknown): Promise<Outcome> {
  const { account_id: accountId, contact_id: contactId, conversation_id: conversationId } = run;
  if (!consentStatusV2Enabled()) return skip('consent_unavailable');
  if (!contactId || !conversationId || channel !== 'whatsapp' || (state !== 'opted_in' && state !== 'opted_out')) return skip('consent_invalid');
  return worker(accountId, (tx) => withConsentSource(tx, 'flow', async () => {
    if (state === 'opted_out') {
      await tx.$executeRaw(Prisma.sql`UPDATE contacts SET opted_out_at=now(), opt_out_source=NULL, updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND opted_out_at IS NULL`);
      return ok;
    }
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`);
    // WhatsApp times are whole seconds: a typed message of the same second counts as the newer one.
    const [newest] = await tx.$queryRaw<{ tapped: boolean }[]>(Prisma.sql`
      SELECT m.interactive_reply_id IS NOT NULL AND m.created_at > now() - make_interval(mins => ${CONSENT_TAP_MINUTES}::int)
        AND EXISTS (SELECT 1 FROM messages asked JOIN flow_runs r ON r.account_id=asked.account_id AND r.id=${run.id}::uuid
          WHERE asked.account_id=m.account_id AND asked.conversation_id=m.conversation_id AND asked.id=m.reply_to_message_id
            AND asked.sender_type='bot' AND asked.created_at >= r.started_at)
        AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.account_id=m.account_id AND c.id=v.contact_id AND c.opted_out_at >= m.created_at)
        AND NOT EXISTS (SELECT 1 FROM contact_consent_events e WHERE e.account_id=m.account_id AND e.contact_id=v.contact_id
          AND e.channel='whatsapp' AND e.state='opted_out' AND e.created_at >= m.created_at) AS tapped
      FROM messages m JOIN conversations v ON v.account_id=m.account_id AND v.id=m.conversation_id AND v.contact_id=${contactId}::uuid
      WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.sender_type='customer'
      ORDER BY m.created_at DESC, (m.interactive_reply_id IS NULL) DESC LIMIT 1`);
    if (!newest?.tapped) return skip('consent_needs_button_tap');
    await tx.$executeRaw(Prisma.sql`UPDATE contacts SET opted_out_at=NULL, opt_out_source=NULL, opted_in_at=now(), opt_in_source=NULL, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND (opted_out_at IS NOT NULL OR opted_in_at IS NULL)`);
    return ok;
  }));
}

/**
 * v2.4-g: the customer's newest message in the run's conversation is their own button or list tap on a message the bot sent since this
 * run started, within CONSENT_TAP_MINUTES (the proof recordWhatsAppConsent uses, without its opt-out checks: this records nothing).
 * A typed message, a tap on the campaign that started the run, or an old tap is no proof. With `replyId`, only a tap on exactly that
 * button or list row counts (the "Add to Mailchimp list" step's consent button), so a "No" or any other tap is no proof either.
 * With `askNodeKey`, the tapped message must also be one this run sent from that step (its message_sent event), since reply ids
 * are only unique within a step.
 */
export async function customerTappedInRun(tx: TenantTransaction, run: Pick<FlowRunRow, 'id' | 'account_id' | 'conversation_id'>,
  replyId?: string, askNodeKey?: string): Promise<boolean> {
  if (!run.conversation_id) return false;
  const [newest] = await tx.$queryRaw<{ tapped: boolean }[]>(Prisma.sql`
    SELECT m.interactive_reply_id IS NOT NULL ${replyId === undefined ? Prisma.empty : Prisma.sql`AND m.interactive_reply_id = ${replyId}`}
      AND m.created_at > now() - make_interval(mins => ${CONSENT_TAP_MINUTES}::int)
      AND EXISTS (SELECT 1 FROM messages asked JOIN flow_runs r ON r.account_id=asked.account_id AND r.id=${run.id}::uuid
        WHERE asked.account_id=m.account_id AND asked.conversation_id=m.conversation_id AND asked.id=m.reply_to_message_id
          AND asked.sender_type='bot' AND asked.created_at >= r.started_at
          ${askNodeKey === undefined ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM flow_run_events e
            WHERE e.account_id=r.account_id AND e.flow_run_id=r.id AND e.event_type='message_sent' AND e.node_key=${askNodeKey}
              AND asked.message_id IS NOT NULL AND e.payload->>'whatsapp_message_id' = asked.message_id)`}) AS tapped
    FROM messages m
    WHERE m.account_id=${run.account_id}::uuid AND m.conversation_id=${run.conversation_id}::uuid AND m.sender_type='customer'
    ORDER BY m.created_at DESC, (m.interactive_reply_id IS NULL) DESC LIMIT 1`);
  return newest?.tapped === true;
}

/**
 * left-c: the same proof on Instagram, where a tap names no message it answers (and its payload is the bare reply id). True only when the
 * customer's newest message carries this reply id and one of these button titles, is under CONSENT_TAP_MINUTES old, and came after this
 * run last sent the step that asks. Typed text has no reply id; no title or no such event is no proof. Nor is a tap when a different
 * question with the same reply id and title went out in this chat in the 24 hours before it (another flow's old "Yes"): the tap may
 * answer that one. The same question asked twice, word for word, is one question.
 */
export async function customerTappedInRunInstagram(tx: TenantTransaction, run: Pick<FlowRunRow, 'id' | 'account_id' | 'conversation_id'>,
  replyId: string, askNodeKey: string, titles: readonly string[]): Promise<boolean> {
  const plain = titles.map((title) => [...title.trim()].slice(0, INSTAGRAM_LIMITS.buttonTitleChars).join('').trim()).filter(Boolean);
  if (!run.conversation_id || !plain.length) return false;
  const [newest] = await tx.$queryRaw<{ tapped: boolean | null }[]>(Prisma.sql`
    SELECT m.interactive_reply_id = ${replyId} AND btrim(m.content_text) = ANY(${plain}::text[])
      AND m.created_at > now() - make_interval(mins => ${CONSENT_TAP_MINUTES}::int)
      AND m.created_at >= (SELECT max(e.created_at) FROM flow_run_events e WHERE e.account_id=m.account_id AND e.flow_run_id=${run.id}::uuid
        AND e.event_type='message_sent' AND e.node_key=${askNodeKey})
      AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.account_id=m.account_id AND o.conversation_id=m.conversation_id AND o.sender_type<>'customer'
        AND o.created_at > m.created_at - interval '24 hours' AND o.created_at <= m.created_at
        AND EXISTS (SELECT 1 FROM jsonb_path_query(o.interactive_payload, '$.**.buttons[*]') b WHERE b->>'id' = ${replyId}
          AND btrim(left(btrim(b->>'title'), ${INSTAGRAM_LIMITS.buttonTitleChars}::int)) = btrim(m.content_text))
        AND o.content_text IS DISTINCT FROM (SELECT asked.content_text FROM flow_run_events e JOIN messages asked ON asked.account_id=e.account_id
            AND asked.conversation_id=m.conversation_id AND asked.message_id = e.payload->>'whatsapp_message_id'
          WHERE e.account_id=m.account_id AND e.flow_run_id=${run.id}::uuid AND e.event_type='message_sent' AND e.node_key=${askNodeKey}
          ORDER BY e.created_at DESC LIMIT 1)) AS tapped
    FROM messages m
    WHERE m.account_id=${run.account_id}::uuid AND m.conversation_id=${run.conversation_id}::uuid AND m.sender_type='customer'
    ORDER BY m.created_at DESC, (m.interactive_reply_id IS NULL) DESC LIMIT 1`);
  return newest?.tapped === true;
}

/**
 * v2.4-g, "Add to Mailchimp list": queued with the proof of the customer's tap on the step's consent button; the job reads the contact's
 * email and sends it as pending. A step without a consent button (saved before it was required) never queues anything.
 */
async function addToEmailList({ run, nodeKey, nodes, channel }: ActionsContext, consentReplyId: unknown, index: number): Promise<Outcome> {
  if (!emailToolsEnabled()) return skip('email_tools_off');
  if (!run.contact_id) return skip('contact_missing');
  const contactId = run.contact_id;
  // The one step whose button or list row has the consent id (publish refuses zero or several; a graph that still has them proves nothing).
  const askSteps = typeof consentReplyId === 'string' && consentReplyId.trim() && nodes ? stepsWithReplyId(nodes.values(), consentReplyId) : [];
  return worker(run.account_id, async (tx) => {
    // A code of its own, not in CONSENT_NOT_RECORDED: nothing was promised to the customer, so the run goes on to its next step.
    if (typeof consentReplyId !== 'string' || askSteps.length !== 1 || !(channel !== 'whatsapp' // On Messenger too a tap names no message, so its title counts.
      ? await customerTappedInRunInstagram(tx, run, consentReplyId, askSteps[0], titlesOfReplyId(nodes!.values(), consentReplyId))
      : await customerTappedInRun(tx, run, consentReplyId, askSteps[0])))
      return skip('email_consent_needs_button_tap');
    await queueEmailToolPushTx(tx, { accountId: run.account_id, source: 'flow', subjectId: run.id, contactId, nodeKey,
      dedupeKey: `etp:flow:${run.id}:${nodeKey}:${index}:${run.transition_seq ?? 0}` });
    return ok;
  });
}

async function runOne(ctx: ActionsContext, action: FlowAction, index: number): Promise<Outcome> {
  const { run, db } = ctx;
  const accountId = run.account_id;
  const contactId = run.contact_id;
  // Publishing refuses them; this is for a version that has them all the same.
  if (ctx.channel === 'messenger' && MESSENGER_REFUSED_ACTIONS.has(action.type)) return skip('unavailable_on_channel');
  switch (action.type) {
    case 'add_tag':
    case 'remove_tag': {
      if (!contactId || !UUID.test(action.tag_id ?? '')) return skip('tag_invalid');
      // A tag or contact that is not this workspace's (or was deleted) is skipped; anything else retries.
      if (action.type === 'remove_tag') {
        return (await removeTag({ db, accountId, contactId, tagId: action.tag_id, ...contactEventOptions(run.vars) })) === 'not_found' ? skip('tag_unavailable') : ok;
      }
      try {
        await addTag({ db, accountId, contactId, tagId: action.tag_id,
          context: { conversation_id: run.conversation_id ?? undefined, vars: run.vars } });
        return ok;
      } catch (err) {
        if (err instanceof ContactTagWriteError && err.status === 404) return skip('tag_unavailable');
        throw err;
      }
    }
    case 'set_field': {
      if (!contactId || (action.target !== 'contact_field' && action.target !== 'custom_field') || typeof action.value !== 'string') return skip('field_invalid');
      const value = (await ctx.interpolate(action.value)).slice(0, 1000);
      const written = await writeContactValue(db, { accountId, contactId, target: action.target, key: action.key, value, ...contactEventOptions(run.vars) });
      return written === 'written' ? ok : skip(written === 'conflict' ? 'save_conflict' : 'field_not_writable');
    }
    case 'set_channel_consent': {
      if (action.channel === 'whatsapp') return recordWhatsAppConsent(ctx, action.state);
      if (!contactId || action.channel !== 'instagram' || (action.state !== 'opted_in' && action.state !== 'opted_out')) return skip('consent_invalid');
      await worker(accountId, (tx) => setChannelConsent(tx, accountId, contactId, 'instagram', action.state, 'flow'));
      return ok;
    }
    case 'subscribe_sequence':
    case 'unsubscribe_sequence':
      if (!contactId || !UUID.test(action.sequence_id ?? '')) return skip('sequence_invalid');
      return action.type === 'subscribe_sequence'
        ? subscribeSequence(accountId, contactId, action.sequence_id, ctx.channel as Channel)
        : unsubscribeSequence(accountId, contactId, action.sequence_id);
    case 'start_flow': {
      if (!UUID.test(action.flow_id ?? '') || action.flow_id === run.flow_id) return skip('flow_invalid');
      // One run per conversation: the flow starts when this run ends (engine.ts endRun).
      const queued = [...new Set([...queuedFlowStarts(run.vars), action.flow_id])].slice(0, 10);
      await worker(accountId, (tx) => tx.$executeRaw(Prisma.sql`UPDATE flow_runs
        SET vars = vars || jsonb_build_object(${START_AFTER_VAR}::text, ${JSON.stringify(queued)}::jsonb)
        WHERE account_id=${accountId}::uuid AND id=${run.id}::uuid AND status='active'`));
      run.vars = { ...run.vars, [START_AFTER_VAR]: queued };
      return ok;
    }
    case 'stop_flow': {
      if (!contactId || !UUID.test(action.flow_id ?? '') || action.flow_id === run.flow_id) return skip('flow_invalid');
      await worker(accountId, (tx) => tx.$executeRaw(Prisma.sql`UPDATE flow_runs
        SET status='cancelled', ended_at=now(), end_reason='stopped_by_flow', wait_until=NULL
        WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND flow_id=${action.flow_id}::uuid
          AND status='active' AND id<>${run.id}::uuid`));
      return ok;
    }
    case 'pause_automations': {
      if (!run.conversation_id) return skip('no_conversation');
      const minutes = action.minutes;
      if (!(PAUSE_MINUTES_CHOICES as readonly (number | null)[]).includes(minutes)) return skip('pause_invalid');
      await pauseAutomations(accountId, { conversationId: run.conversation_id, minutes, byUserId: null });
      return ok;
    }
    case 'resume_automations':
      if (!run.conversation_id) return skip('no_conversation');
      await resumeAutomations(accountId, { conversationId: run.conversation_id, byUserId: null });
      return ok;
    case 'log_conversion':
      if (!UUID.test(action.event_type_id ?? '')) return skip('conversion_invalid');
      await logConversion(accountId, { eventTypeId: action.event_type_id, contactId, flowId: run.flow_id, runId: run.id,
        nodeKey: ctx.nodeKey, channel: ctx.channel as Channel });
      return ok;
    case 'set_conversation_status': {
      if (!run.conversation_id) return skip('no_conversation');
      if (action.status !== 'open' && action.status !== 'closed') return skip('status_invalid');
      await worker(accountId, (tx) => tx.$executeRaw(Prisma.sql`UPDATE conversations SET status=${action.status}, updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${run.conversation_id}::uuid`));
      return ok;
    }
    case 'create_deal': {
      if (!contactId) return skip('deal_invalid');
      const title = (await ctx.interpolate(typeof action.title === 'string' ? action.title : '')).trim();
      if (!title) return skip('deal_invalid');
      const created = await createDeal({ accountId, userId: run.user_id, contactId, pipelineId: action.pipeline_id,
        stageId: action.stage_id, title, value: typeof action.value === 'number' ? action.value : 0 });
      return created === 'created' ? ok : skip(created === 'exists' ? 'deal_exists' : 'deal_stage_invalid');
    }
    case 'move_deal_stage': {
      if (!contactId) return skip('deal_invalid');
      const moved = await moveDealStage({ accountId, contactId, pipelineId: action.pipeline_id, stageId: action.stage_id,
        status: action.status ?? null,
        // A flow started by this deal's own move never moves it again (automation loop guard).
        startedByDealId: dealThatStartedRun({ vars: run.vars }) });
      return moved === 'moved' ? ok : skip(`deal_${moved}`);
    }
    case 'notify_team': {
      const audience = noticeAudience(action.target);
      if (!audience) return skip('notify_invalid');
      // Fixed text (the flow's name) plus the author's note; never the customer's message, never interpolated.
      const note = typeof action.note === 'string' ? action.note.trim().slice(0, FLOW_STEP_LIMITS.notifyNoteChars) : '';
      const title = note ? `${ctx.flowName}: ${note}` : ctx.flowName;
      const notified = await notifyTeam({
        accountId, sourceId: run.flow_id, audience, title: title || 'Flow',
        conversationId: run.conversation_id, contactId,
        dedupeKey: `flow-notice:${run.id}:${ctx.nodeKey}:${run.transition_seq ?? 0}:${index}`,
      });
      return notified.length ? ok : skip('nobody_to_notify');
    }
    case 'add_to_email_list':
      return addToEmailList(ctx, action.consent_reply_id, index);
    default:
      return skip('action_unknown');
  }
}

/**
 * Subscribes the contact to an active-or-draft sequence of this workspace on
 * the run's channel. Idempotent: an existing subscription is left as it is
 * (5H owns the schedule; the first message is due after its own delay).
 */
async function subscribeSequence(accountId: string, contactId: string, sequenceId: string, channel: Channel): Promise<Outcome> {
  return worker(accountId, async (tx) => {
    const [sequence] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text FROM sequences
      WHERE account_id=${accountId}::uuid AND id=${sequenceId}::uuid AND channel=${channel} AND status IN ('active','draft','paused')`);
    if (!sequence) return skip('sequence_unavailable');
    const [optedOut] = await tx.$queryRaw<{ out: boolean }[]>(Prisma.sql`SELECT (opted_out_at IS NOT NULL
        OR (${channel}='instagram' AND instagram_opted_out_at IS NOT NULL)) AS out
      FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`);
    if (!optedOut || optedOut.out) return skip('contact_unsubscribed');
    // A subscription in progress is left alone; one that ended (completed or unsubscribed) starts over.
    await tx.$executeRaw(Prisma.sql`INSERT INTO sequence_subscriptions(account_id, sequence_id, contact_id, next_position, next_due_at)
      SELECT ${accountId}::uuid, ${sequenceId}::uuid, ${contactId}::uuid, 0,
        now() + COALESCE((SELECT make_interval(mins => m.delay_amount * CASE m.delay_unit WHEN 'minutes' THEN 1 WHEN 'hours' THEN 60 ELSE 1440 END)
          FROM sequence_messages m WHERE m.account_id=${accountId}::uuid AND m.sequence_id=${sequenceId}::uuid AND m.active
          ORDER BY m.position LIMIT 1), interval '0')
      ON CONFLICT (account_id, sequence_id, contact_id) DO UPDATE
        SET status='active', next_position=0, next_due_at=EXCLUDED.next_due_at, claimed_at=NULL, ended_at=NULL, subscribed_at=now()
        WHERE sequence_subscriptions.status IN ('completed','unsubscribed')`);
    return ok;
  });
}

/** Ends the contact's subscription at once (sends stop; nothing is deleted). */
async function unsubscribeSequence(accountId: string, contactId: string, sequenceId: string): Promise<Outcome> {
  await worker(accountId, (tx) => tx.$executeRaw(Prisma.sql`UPDATE sequence_subscriptions
    SET status='unsubscribed', ended_at=now(), next_due_at=NULL, claimed_at=NULL
    WHERE account_id=${accountId}::uuid AND sequence_id=${sequenceId}::uuid AND contact_id=${contactId}::uuid
      AND status IN ('active','sending')`));
  return ok;
}
