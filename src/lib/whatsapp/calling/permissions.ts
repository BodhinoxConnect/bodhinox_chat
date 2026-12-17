/**
 * Permission to call a customer on WhatsApp (v2.0-c): asking for it, recording the replies, reading it for the chat
 * and the "Call permissions" list, and the number's settings for it. Server only, behind
 * WHATSAPP_CALLING_OUTBOUND_ENABLED (checked by the callers).
 *
 * Asking is an outbound intent: the 'requested' event commits first (it already counts toward our limits: 1 in 24
 * hours, 2 in 7 days per contact and number), then Meta is asked once. A refusal gives the attempt back; an unclear
 * result keeps counting and is never sent again. A blocked or opted-out contact is never asked.
 *
 * A reply is a system event, not customer text: it changes the permission and adds an event (shown as a line in the
 * chat). It never writes a message, raises the unread count, opens the 24-hour window or reaches AI, flows or rules.
 *
 * Reads and settings run as the member (app role). whatsapp_call_permissions and whatsapp_call_permission_events are
 * written by the worker role only. Logs carry ids and outcome codes.
 */
import { Prisma } from '@prisma/client';
import type { AccountRole } from '@/lib/auth/roles';
import { CallError, type CallErrorCode } from '@/lib/calls/errors';
import { isSuspended } from '@/lib/billing/suspension';
import { callReturnedSql, MISSED_MARK_HOURS } from '@/lib/calls/call-list';
import { getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { loadPhoneMask, maskContactIdentifier } from '@/lib/inbox/masking-apply';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { manualReplyBlockIn } from '@/lib/platform/lifecycle';
import { agentSenderId } from '../agent-attribution';
import { decrypt } from '../encryption';
import { MetaApiError } from '../meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from '../numbers';
import { apiSendMarker } from '@/lib/reports/message-log-config';
import { isRecipientNotAllowedError, phoneVariants } from '../phone-utils';
import { resolveContactSendTarget } from '../wa-identity';
import { getCallPermission, metaOutcome, sendCallPermissionRequest, sendCallPermissionTemplate, type CallRecipient } from './meta-calls';
import { unixTime } from './parse';
import { getCallingState, type CallingState } from './settings';

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_MS = 24 * HOUR_MS;
/** A temporary permission without an expiry from Meta lasts this long. */
const TEMPORARY_MS = 7 * 24 * HOUR_MS;
export const REQUEST_BODY_MAX = 1024;
export const REQUEST_LIMIT_24H = 1;
export const REQUEST_LIMIT_7D = 2;

const t = getT('Calls.permission');

export type StoredStatus = 'none' | 'pending' | 'granted' | 'declined';
export type PermissionStatus = StoredStatus | 'expired';

/** The status to act on: Meta sends nothing when a temporary grant runs out. */
export function effectiveStatus(
  row: { status: string; is_permanent: boolean; expires_at: Date | null } | null, now: Date = new Date(),
): PermissionStatus {
  if (!row) return 'none';
  if (row.status === 'granted' && !row.is_permanent && row.expires_at && row.expires_at <= now) return 'expired';
  return row.status as StoredStatus;
}

/** What requestRefusal and callRefusal look at. */
export interface PermissionFacts {
  conversation: boolean;
  callingOn: boolean;
  blocked: boolean;
  optedOut: boolean;
  hasAddress: boolean;
  status: PermissionStatus;
  requests24h: number;
  requests7d: number;
  windowOpen: boolean;
  hasTemplate: boolean;
}

function contactRefusal(facts: PermissionFacts): CallErrorCode | null {
  if (!facts.conversation) return 'conversation_not_found';
  if (!facts.callingOn) return 'calling_off';
  if (facts.blocked) return 'contact_blocked';
  if (facts.optedOut) return 'contact_opted_out';
  if (!facts.hasAddress) return 'no_address';
  return null;
}

/** Why permission cannot be asked for now, or null. */
export function requestRefusal(facts: PermissionFacts, bodyLength = 0): CallErrorCode | null {
  const refusal = contactRefusal(facts);
  if (refusal) return refusal;
  if (facts.status === 'granted') return 'already_granted';
  if (facts.requests24h >= REQUEST_LIMIT_24H) return 'limit_24h';
  if (facts.requests7d >= REQUEST_LIMIT_7D) return 'limit_7d';
  if (!facts.windowOpen && !facts.hasTemplate) return 'window_closed';
  if (bodyLength > REQUEST_BODY_MAX) return 'invalid_message';
  return null;
}

/** Why this contact cannot be called now, or null. */
export function callRefusal(facts: PermissionFacts): CallErrorCode | null {
  return contactRefusal(facts) ?? (facts.status === 'granted' ? null : 'no_permission');
}

const REFUSAL_STATUS: Partial<Record<CallErrorCode, number>> = {
  conversation_not_found: 404, not_found: 404, no_address: 400, invalid_message: 400, workspace_blocked: 403,
};
export const refuse = (code: CallErrorCode) => new CallError(code, REFUSAL_STATUS[code] ?? 409);

function log(event: string, ids: Record<string, string | null>, outcome: string): void {
  console.warn(`[call-permission] ${event}`, { ...ids, outcome });
}

// ---- reading -------------------------------------------------------------------------------------------------

export interface PermissionContext {
  facts: PermissionFacts;
  contactId: string;
  configId: string;
  numberLabel: string;
  target: CallRecipient | null;
  phoneNumberId: string;
  accessTokenEnc: string;
  template: { name: string; language: string } | null;
  row: { status: string; is_permanent: boolean; expires_at: Date | null; last_request_at: Date | null } | null;
  /** The database clock when this was read. */
  readAt: Date;
}

async function requestCounts(tx: TenantTransaction, accountId: string, configId: string, contactId: string): Promise<{ day: number; week: number }> {
  const [counts] = await tx.$queryRaw<{ day: number; week: number }[]>`
    SELECT count(*) FILTER (WHERE occurred_at > now() - interval '24 hours')::int AS day, count(*)::int AS week
    FROM whatsapp_call_permission_events
    WHERE account_id = ${accountId}::uuid AND contact_id = ${contactId}::uuid AND whatsapp_config_id = ${configId}::uuid
      AND kind = 'requested' AND (outcome IS NULL OR outcome IN ('sent', 'uncertain')) AND occurred_at > now() - interval '7 days'`;
  return counts;
}

/** Everything about a WhatsApp conversation this member sees; conversation_not_found for any other id. */
export async function loadPermissionContext(tx: TenantTransaction, accountId: string, conversationId: string): Promise<PermissionContext> {
  const [conversation] = await tx.$queryRaw<{
    contact_id: string; phone: string | null; wa_user_id: string | null; blocked_at: Date | null;
    opted_out_at: Date | null; whatsapp_config_id: string | null; last_customer_at: Date | null; read_at: Date;
  }[]>`
    SELECT c.contact_id::text AS contact_id, ct.phone, ct.wa_user_id, ct.blocked_at, ct.opted_out_at,
      c.whatsapp_config_id::text AS whatsapp_config_id, now() AS read_at,
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id = c.account_id AND m.conversation_id = c.id
        AND m.sender_type = 'customer') AS last_customer_at
    FROM conversations c JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${conversationId}::uuid AND c.channel = 'whatsapp' AND ${conversationVisible('c')}`;
  if (!conversation) throw refuse('conversation_not_found');
  // The conversation's number; the workspace default for a legacy row.
  const number = await getNumberConfig(tx, accountId, conversation.whatsapp_config_id).catch((error: unknown) => {
    if (error instanceof NoNumberError) throw refuse('calling_off');
    throw error;
  });
  const key = { account_id: accountId, whatsapp_config_id: number.id };
  const settings = await tx.whatsapp_call_settings.findUnique({
    where: { account_id_whatsapp_config_id: key },
    select: { calling_enabled: true, permission_template_name: true, permission_template_language: true },
  });
  const row = await tx.whatsapp_call_permissions.findUnique({
    where: { account_id_whatsapp_config_id_contact_id: { ...key, contact_id: conversation.contact_id } },
    select: { status: true, is_permanent: true, expires_at: true, last_request_at: true },
  });
  const counts = await requestCounts(tx, accountId, number.id, conversation.contact_id);
  const target = resolveContactSendTarget(conversation);
  const template = settings?.permission_template_name && settings.permission_template_language
    ? { name: settings.permission_template_name, language: settings.permission_template_language } : null;
  const last = conversation.last_customer_at;
  return {
    facts: {
      conversation: true,
      callingOn: !!settings?.calling_enabled && !number.coexistence_onboarded_at && !isNumberDisconnected(number),
      blocked: !!conversation.blocked_at, optedOut: !!conversation.opted_out_at, hasAddress: !!target,
      status: effectiveStatus(row, conversation.read_at), requests24h: counts.day, requests7d: counts.week,
      windowOpen: !!last && conversation.read_at.getTime() - last.getTime() < WINDOW_MS, hasTemplate: !!template,
    },
    contactId: conversation.contact_id,
    configId: number.id, numberLabel: number.display_name || number.display_phone_number || number.phone_number_id, target,
    phoneNumberId: number.phone_number_id, accessTokenEnc: number.access_token, template, row, readAt: conversation.read_at,
  };
}

const asWorker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

// ---- asking --------------------------------------------------------------------------------------------------

export interface PermissionMetaClient {
  sendCallPermissionRequest: typeof sendCallPermissionRequest;
  sendCallPermissionTemplate: typeof sendCallPermissionTemplate;
  getCallPermission: typeof getCallPermission;
}
const defaultClient: PermissionMetaClient = { sendCallPermissionRequest, sendCallPermissionTemplate, getCallPermission };

export interface RequestArgs {
  accountId: string;
  /** The member asking; omitted for the automatic request and one asked through the public API. */
  userId?: string;
  role: AccountRole;
  conversationId: string;
  body?: string;
  source: 'agent' | 'auto_missed' | 'api';
  /** auto_missed only: the missed call; one request per call. */
  callId?: string;
  /** Called once the request is on record, just before Meta is asked: an error thrown earlier sent nothing. */
  onRecorded?: () => void;
}

/**
 * Asks once. Throws CallError for a refusal (ours: nothing was sent; Meta's: 'refused' with its code) and
 * UncertainDispatchError when the result is unknown. Returns null when this missed call was already handled.
 */
export async function requestCallPermission(
  args: RequestArgs, client: PermissionMetaClient = defaultClient,
): Promise<{ eventId: string; messageId: string | null; via: 'freeform' | 'template' } | null> {
  const { accountId, conversationId } = args;
  // No member: read on the worker role, and sent as the workspace.
  const automatic = args.source !== 'agent';
  const body = args.body?.trim() || '';
  const context: TenantContext = automatic ? { accountId, role: 'owner' } : { accountId, userId: args.userId, role: args.role };
  const prisma = automatic ? getWorkerPrisma() : getPrisma();
  const ctx = await withTenant(context, async (tx) => {
    const loaded = await loadPermissionContext(tx, accountId, conversationId);
    // As every manual send: never from the demo workspace or one whose replies a platform admin blocked.
    if (await manualReplyBlockIn(tx, accountId)) throw refuse('workspace_blocked');
    // As every automatic send: nothing while the workspace is suspended or closing.
    if (automatic && await isSuspended(tx, accountId)) throw refuse('workspace_blocked');
    return loaded;
  }, prisma);
  const refusal = requestRefusal(ctx.facts, body.length);
  if (refusal) throw refuse(refusal);
  const via = ctx.facts.windowOpen ? 'freeform' as const : 'template' as const;
  const pair = Prisma.sql`account_id = ${accountId}::uuid AND whatsapp_config_id = ${ctx.configId}::uuid AND contact_id = ${ctx.contactId}::uuid`;

  // Claim: the pair's row is locked, so two requests at once are counted one after the other.
  const event = await asWorker(accountId, async (tx) => {
    await tx.$executeRaw`
      INSERT INTO whatsapp_call_permissions (account_id, whatsapp_config_id, contact_id)
      VALUES (${accountId}::uuid, ${ctx.configId}::uuid, ${ctx.contactId}::uuid) ON CONFLICT DO NOTHING`;
    const [row] = await tx.$queryRaw<{ status: string; is_permanent: boolean; expires_at: Date | null }[]>(
      Prisma.sql`SELECT status, is_permanent, expires_at FROM whatsapp_call_permissions WHERE ${pair} FOR UPDATE`);
    const counts = await requestCounts(tx, accountId, ctx.configId, ctx.contactId);
    const again = requestRefusal({ ...ctx.facts, status: effectiveStatus(row), requests24h: counts.day, requests7d: counts.week });
    if (again) throw refuse(again);
    const [inserted] = await tx.$queryRaw<{ id: string; occurred_at: Date }[]>`
      INSERT INTO whatsapp_call_permission_events
        (account_id, whatsapp_config_id, contact_id, conversation_id, kind, source, via, actor_user_id, call_id, occurred_at)
      VALUES (${accountId}::uuid, ${ctx.configId}::uuid, ${ctx.contactId}::uuid, ${conversationId}::uuid, 'requested', ${args.source},
        ${via}, ${args.userId ?? null}::uuid, ${args.callId ?? null}::uuid, now())
      ON CONFLICT DO NOTHING RETURNING id::text AS id, occurred_at`;
    return inserted ?? null;
  });
  if (!event) return null;
  args.onRecorded?.();

  const settle = (outcome: 'refused' | 'uncertain', code: number | null) => asWorker(accountId, (tx) => tx.$executeRaw`
    UPDATE whatsapp_call_permission_events SET outcome = ${outcome}, meta_error_code = ${code}::int
    WHERE account_id = ${accountId}::uuid AND id = ${event.id}::uuid AND outcome IS NULL`);
  const target = ctx.target!;
  const text = via === 'template' ? t('templateMessage', { name: ctx.template!.name }) : body || t('defaultBody');
  let wamid: string;
  try {
    // Committed: the request is on record before Meta is asked, and is never sent twice.
    ({ messageId: wamid } = await dispatchOnce(accountId, `call-permission:${event.id}`, async () => {
      const auth = { phoneNumberId: ctx.phoneNumberId, accessToken: decrypt(ctx.accessTokenEnc) };
      let lastError: unknown = null;
      for (const value of target.isPhone ? phoneVariants(target.target) : [target.target]) {
        const to = { target: value, isPhone: target.isPhone };
        try {
          return via === 'template'
            ? await client.sendCallPermissionTemplate({ ...auth, to, ...ctx.template! })
            : await client.sendCallPermissionRequest({ ...auth, to, bodyText: text });
        } catch (error) {
          // Only a refused recipient (nothing was sent) is tried in its other spelling.
          if (!isRecipientNotAllowedError(error instanceof Error ? error.message : String(error))) throw error;
          lastError = error;
        }
      }
      throw lastError;
    }));
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      await settle('uncertain', null);
      log('request', { event: event.id }, 'uncertain');
      throw error;
    }
    const code = error instanceof MetaApiError ? error.code ?? null : null;
    await settle('refused', code);
    log('request', { event: event.id }, 'refused');
    throw new CallError('refused', 422, code ?? undefined);
  }

  const messageId = await asWorker(accountId, async (tx) => {
    const sender = automatic ? 'bot' : 'agent';
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO messages (account_id, conversation_id, sender_type, sender_id, content_type, content_text, interactive_payload, message_id, status)
      VALUES (${accountId}::uuid, ${conversationId}::uuid, ${sender}, ${agentSenderId(sender, args.userId)}::uuid, 'interactive', ${text},
        ${JSON.stringify({ kind: 'call_permission_request', via, ...apiSendMarker(args.source) })}::jsonb, ${wamid}, 'sent')
      ON CONFLICT (conversation_id, message_id) DO NOTHING RETURNING id::text AS id`;
    // An agent stepping in pauses the bot, as every inbox send does.
    await tx.$executeRaw`
      UPDATE conversations SET last_message_text = ${text}, last_message_at = now(), updated_at = now(),
        bot_paused = CASE WHEN ${sender} = 'agent' THEN true ELSE bot_paused END
      WHERE account_id = ${accountId}::uuid AND id = ${conversationId}::uuid`;
    await tx.$executeRaw`
      UPDATE whatsapp_call_permission_events SET outcome = 'sent', wamid = ${wamid}
      WHERE account_id = ${accountId}::uuid AND id = ${event.id}::uuid`;
    // 'pending' unless a valid grant is there, or the customer's reply got here first.
    const keep = Prisma.sql`((status = 'granted' AND (is_permanent OR expires_at IS NULL OR expires_at > now()))
      OR COALESCE(last_reply_at >= date_trunc('second', ${event.occurred_at}::timestamptz), false))`;
    await tx.$executeRaw(Prisma.sql`
      UPDATE whatsapp_call_permissions SET status = CASE WHEN ${keep} THEN status ELSE 'pending' END,
        is_permanent = CASE WHEN ${keep} THEN is_permanent ELSE false END, expires_at = CASE WHEN ${keep} THEN expires_at END,
        last_request_at = ${event.occurred_at}, last_request_by = ${args.userId ?? null}::uuid, updated_at = now()
      WHERE ${pair}`);
    return rows[0]?.id ?? null;
  });
  log('request', { event: event.id }, 'sent');
  return { eventId: event.id, messageId, via };
}

/**
 * Meta accepted a request and later reported it failed, so the customer never got it: the attempt is given back and
 * 'pending' ends. Runs after the message itself was marked failed; does nothing for any other message or a replay.
 */
export async function failPermissionRequest(accountId: string, wamid: string, code: unknown): Promise<void> {
  const errorCode = Number.isInteger(code) && Math.abs(code as number) < 2 ** 31 ? code as number : null;
  await asWorker(accountId, (tx) => tx.$executeRaw`
    WITH failed AS (
      UPDATE whatsapp_call_permission_events e SET outcome = 'refused', meta_error_code = ${errorCode}::int
      WHERE e.account_id = ${accountId}::uuid AND e.wamid = ${wamid} AND e.kind = 'requested' AND e.outcome = 'sent'
        AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id = e.account_id AND m.message_id = e.wamid AND m.status = 'failed')
      RETURNING e.whatsapp_config_id, e.contact_id, e.occurred_at)
    UPDATE whatsapp_call_permissions p SET status = 'none', updated_at = now() FROM failed f
    WHERE p.account_id = ${accountId}::uuid AND p.whatsapp_config_id = f.whatsapp_config_id AND p.contact_id = f.contact_id
      AND p.status = 'pending' AND p.last_request_at <= f.occurred_at`);
}

// ---- replies -------------------------------------------------------------------------------------------------

export interface ParsedPermissionReply {
  wamid: string;
  granted: boolean;
  permanent: boolean;
  expiresAt: Date | null;
  source: 'user_action' | 'automatic';
  at: Date;
}

/** Meta's call_permission_reply, allow-listed; null when it is not one we understand. */
export function parsePermissionReply(message: { id?: unknown; timestamp?: unknown; interactive?: unknown }): ParsedPermissionReply | null {
  const reply = (message.interactive as { call_permission_reply?: unknown } | null | undefined)?.call_permission_reply as
    { response?: unknown; is_permanent?: unknown; expiration_timestamp?: unknown; response_source?: unknown } | null | undefined;
  const at = unixTime(message.timestamp);
  if (!reply || typeof reply !== 'object' || !at || typeof message.id !== 'string' || !message.id || message.id.length > 300) return null;
  if (reply.response !== 'accept' && reply.response !== 'reject') return null;
  const granted = reply.response === 'accept';
  const permanent = granted && reply.is_permanent === true;
  return {
    wamid: message.id, granted, permanent, at,
    expiresAt: granted && !permanent ? unixTime(reply.expiration_timestamp) ?? new Date(at.getTime() + TEMPORARY_MS) : null,
    source: reply.response_source === 'automatic' ? 'automatic' : 'user_action',
  };
}

/**
 * Records a reply once. A malformed one is dropped: it never becomes customer text. Meta also sends replies on its own,
 * so the contact's conversation on the number is noted when there is one and never created.
 */
export async function applyCallPermissionReply(args: {
  accountId: string; whatsappConfigId: string; contactId: string;
  message: { id?: unknown; timestamp?: unknown; interactive?: unknown };
}): Promise<'applied' | 'replayed' | 'malformed'> {
  const reply = parsePermissionReply(args.message);
  if (!reply) {
    log('reply', { contact: args.contactId }, 'malformed');
    return 'malformed';
  }
  const { accountId, whatsappConfigId, contactId } = args;
  const kind = reply.granted ? 'granted' : 'declined';
  return asWorker(accountId, async (tx) => {
    const inserted = await tx.$executeRaw`
      INSERT INTO whatsapp_call_permission_events
        (account_id, whatsapp_config_id, contact_id, conversation_id, kind, source, is_permanent, expires_at, wamid, occurred_at)
      VALUES (${accountId}::uuid, ${whatsappConfigId}::uuid, ${contactId}::uuid,
        (SELECT c.id FROM conversations c WHERE c.account_id = ${accountId}::uuid AND c.contact_id = ${contactId}::uuid AND c.channel = 'whatsapp'
          AND (c.whatsapp_config_id = ${whatsappConfigId}::uuid OR c.whatsapp_config_id IS NULL)
          ORDER BY c.whatsapp_config_id NULLS LAST, c.created_at, c.id LIMIT 1), ${kind}, ${reply.source},
        ${reply.permanent}, ${reply.expiresAt}::timestamptz, ${reply.wamid}, ${reply.at}::timestamptz)
      ON CONFLICT DO NOTHING`;
    if (inserted === 0) return 'replayed';
    // An older reply delivered late keeps its event but does not undo a newer one.
    await tx.$executeRaw`
      INSERT INTO whatsapp_call_permissions AS p
        (account_id, whatsapp_config_id, contact_id, status, is_permanent, expires_at, response_source, last_reply_at)
      VALUES (${accountId}::uuid, ${whatsappConfigId}::uuid, ${contactId}::uuid, ${kind}, ${reply.permanent}, ${reply.expiresAt}::timestamptz,
        ${reply.source}, ${reply.at}::timestamptz)
      ON CONFLICT (account_id, whatsapp_config_id, contact_id) DO UPDATE SET status = EXCLUDED.status, is_permanent = EXCLUDED.is_permanent,
        expires_at = EXCLUDED.expires_at, response_source = EXCLUDED.response_source, last_reply_at = EXCLUDED.last_reply_at, updated_at = now()
      WHERE p.last_reply_at IS NULL OR p.last_reply_at <= EXCLUDED.last_reply_at`;
    return 'applied';
  });
}

// ---- the chat ------------------------------------------------------------------------------------------------

export interface CallMember { accountId: string; userId: string; role: AccountRole }

export interface PermissionEventView {
  id: string;
  kind: 'granted' | 'declined';
  source: 'user_action' | 'automatic';
  at: string;
  is_permanent: boolean;
  expires_at: string | null;
}

export interface ConversationCallState {
  /** Calling is on for this conversation's number. */
  enabled: boolean;
  status: PermissionStatus;
  is_permanent: boolean;
  expires_at: string | null;
  last_request_at: string | null;
  can_request: boolean;
  request_block: CallErrorCode | null;
  /** How a request would go out now. */
  via: 'freeform' | 'template' | null;
  can_call: boolean;
  call_block: CallErrorCode | null;
  /** A missed call from this contact in the last 48 hours that nobody returned. */
  call_back: boolean;
  number: { id: string; label: string };
  events: PermissionEventView[];
}

export async function getConversationCallState(member: CallMember, conversationId: string): Promise<ConversationCallState> {
  return withTenant(member, async (tx) => {
    const ctx = await loadPermissionContext(tx, member.accountId, conversationId);
    const events = await tx.$queryRaw<{
      id: string; kind: 'granted' | 'declined'; source: 'user_action' | 'automatic'; occurred_at: Date; is_permanent: boolean; expires_at: Date | null;
    }[]>`
      SELECT id::text AS id, kind, source, occurred_at, is_permanent, expires_at FROM whatsapp_call_permission_events
      WHERE account_id = ${member.accountId}::uuid AND contact_id = ${ctx.contactId}::uuid AND whatsapp_config_id = ${ctx.configId}::uuid
        AND kind IN ('granted', 'declined')
      ORDER BY occurred_at DESC, id LIMIT 20`;
    const [{ missed }] = await tx.$queryRaw<{ missed: boolean }[]>(Prisma.sql`
      SELECT EXISTS (SELECT 1 FROM whatsapp_calls c
        WHERE c.account_id = ${member.accountId}::uuid AND c.contact_id = ${ctx.contactId}::uuid AND c.whatsapp_config_id = ${ctx.configId}::uuid
          AND c.direction = 'inbound' AND c.status = 'missed' AND c.started_at > now() - make_interval(hours => ${MISSED_MARK_HOURS}::int)
          AND NOT ${Prisma.raw(callReturnedSql('c'))}) AS missed`);
    const requestBlock = requestRefusal(ctx.facts);
    const callBlock = callRefusal(ctx.facts);
    const granted = ctx.row?.status === 'granted';
    return {
      enabled: ctx.facts.callingOn,
      status: ctx.facts.status,
      is_permanent: ctx.row?.is_permanent ?? false,
      expires_at: granted ? ctx.row?.expires_at?.toISOString() ?? null : null,
      last_request_at: ctx.row?.last_request_at?.toISOString() ?? null,
      can_request: requestBlock === null, request_block: requestBlock,
      via: requestBlock !== null ? null : ctx.facts.windowOpen ? 'freeform' : 'template',
      can_call: callBlock === null, call_block: callBlock,
      call_back: missed,
      number: { id: ctx.configId, label: ctx.numberLabel },
      events: events.map((e) => ({
        id: e.id, kind: e.kind, source: e.source, at: e.occurred_at.toISOString(), is_permanent: e.is_permanent,
        expires_at: e.expires_at?.toISOString() ?? null,
      })),
    };
  });
}

/** "Check with WhatsApp": reads Meta's own state once and records it. */
export async function syncCallPermission(
  member: CallMember, conversationId: string, client: PermissionMetaClient = defaultClient,
): Promise<ConversationCallState> {
  const ctx = await withTenant(member, (tx) => loadPermissionContext(tx, member.accountId, conversationId));
  if (!ctx.facts.callingOn) throw refuse('calling_off');
  if (!ctx.target) throw refuse('no_address');
  let state: Awaited<ReturnType<typeof getCallPermission>>;
  try {
    state = await client.getCallPermission({ phoneNumberId: ctx.phoneNumberId, accessToken: decrypt(ctx.accessTokenEnc), to: ctx.target });
  } catch (error) {
    const refused = metaOutcome(error) === 'refused';
    log('check', { conversation: conversationId }, refused ? 'refused' : 'failed');
    if (refused) throw new CallError('refused', 422, (error as MetaApiError).code ?? undefined);
    throw new CallError('check_failed', 502);
  }
  const { accountId } = member;
  await asWorker(accountId, async (tx) => {
    if (state.status === 'no_permission') {
      // Only a grant we already had when we asked: a reply that arrived meanwhile is newer than this answer.
      await tx.$executeRaw`
        UPDATE whatsapp_call_permissions SET status = 'none', is_permanent = false, expires_at = NULL, response_source = 'sync', updated_at = now()
        WHERE account_id = ${accountId}::uuid AND whatsapp_config_id = ${ctx.configId}::uuid AND contact_id = ${ctx.contactId}::uuid
          AND status = 'granted' AND updated_at <= ${ctx.readAt}::timestamptz`;
      return;
    }
    const permanent = state.status === 'permanent';
    const expiresAt = permanent ? null : state.expiration ?? new Date(Date.now() + TEMPORARY_MS);
    await tx.$executeRaw`
      INSERT INTO whatsapp_call_permissions AS p (account_id, whatsapp_config_id, contact_id, status, is_permanent, expires_at, response_source)
      VALUES (${accountId}::uuid, ${ctx.configId}::uuid, ${ctx.contactId}::uuid, 'granted', ${permanent}, ${expiresAt}::timestamptz, 'sync')
      ON CONFLICT (account_id, whatsapp_config_id, contact_id) DO UPDATE SET status = 'granted', is_permanent = EXCLUDED.is_permanent,
        expires_at = EXCLUDED.expires_at, response_source = 'sync', updated_at = now()
      WHERE p.updated_at <= ${ctx.readAt}::timestamptz`;
  });
  return getConversationCallState(member, conversationId);
}

// ---- the list ------------------------------------------------------------------------------------------------

export const PERMISSION_FILTERS = ['pending', 'granted', 'declined', 'expired'] as const;
export type PermissionFilterStatus = (typeof PERMISSION_FILTERS)[number];
export const PERMISSION_PAGE_SIZE = 30;

export interface PermissionListFilter {
  status: PermissionFilterStatus | null;
  numberId: string | null;
  limit: number;
  cursor: { at: string; id: string } | null;
}

export interface PermissionListItem {
  id: string;
  status: PermissionStatus;
  is_permanent: boolean;
  expires_at: string | null;
  last_request_at: string | null;
  updated_at: string;
  conversation_id: string | null;
  contact: { id: string; name: string | null; phone: string | null };
  number: { id: string; label: string };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** The list filter of a request. Throws CallError invalid_filter or invalid_cursor (400). */
export function parsePermissionFilter(params: URLSearchParams): PermissionListFilter {
  const status = params.get('status') || null;
  const numberId = params.get('number_id') || null;
  const rawLimit = params.get('limit');
  const limit = rawLimit ? Number(/^\d{1,3}$/.test(rawLimit) ? rawLimit : Number.NaN) : PERMISSION_PAGE_SIZE;
  if ((status && !(PERMISSION_FILTERS as readonly string[]).includes(status)) || (numberId && !UUID.test(numberId)) || !(limit >= 1 && limit <= 100)) {
    throw new CallError('invalid_filter', 400);
  }
  const raw = params.get('cursor');
  let cursor: PermissionListFilter['cursor'] = null;
  if (raw) {
    const [at = '', id = ''] = raw.split('|');
    if (!CURSOR_TIME.test(at) || !UUID.test(id) || Number.isNaN(Date.parse(at)) || new Date(at).toISOString().slice(0, 19) !== at.slice(0, 19)) {
      throw new CallError('invalid_cursor', 400);
    }
    cursor = { at, id };
  }
  return { status: status as PermissionFilterStatus | null, numberId, limit, cursor };
}

/**
 * Contacts who were asked or replied, newest change first. A member sees the contacts whose WhatsApp conversation
 * they see; a contact with no conversation on that number is listed for owners and admins only.
 */
export async function listCallPermissions(
  member: CallMember, filter: PermissionListFilter,
): Promise<{ permissions: PermissionListItem[]; next_cursor: string | null }> {
  return withTenant(member, async (tx) => {
    const pairSql = Prisma.sql`cv.account_id = p.account_id AND cv.contact_id = p.contact_id AND cv.channel = 'whatsapp'
      AND (cv.whatsapp_config_id = p.whatsapp_config_id OR cv.whatsapp_config_id IS NULL)`;
    const expired = Prisma.sql`(p.status = 'granted' AND NOT p.is_permanent AND COALESCE(p.expires_at <= now(), false))`;
    const admin = member.role === 'owner' || member.role === 'admin';
    const where = [Prisma.sql`p.account_id = ${member.accountId}::uuid AND p.status <> 'none'`,
      admin ? Prisma.sql`(vis.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM conversations cv WHERE ${pairSql}))` : Prisma.sql`vis.id IS NOT NULL`];
    if (filter.status === 'expired') where.push(expired);
    else if (filter.status) where.push(Prisma.sql`p.status = ${filter.status} AND NOT ${expired}`);
    if (filter.numberId) where.push(Prisma.sql`p.whatsapp_config_id = ${filter.numberId}::uuid`);
    if (filter.cursor) where.push(Prisma.sql`(p.updated_at, p.id) < (${filter.cursor.at}::timestamptz, ${filter.cursor.id}::uuid)`);
    const rows = await tx.$queryRaw<{
      id: string; status: string; expired: boolean; is_permanent: boolean; expires_at: Date | null; last_request_at: Date | null; updated_at: Date;
      cursor_at: string; conversation_id: string | null; contact_id: string; name: string | null; phone: string | null; number_id: string; number_label: string;
    }[]>(Prisma.sql`
      SELECT p.id::text AS id, p.status, ${expired} AS expired, p.is_permanent, p.expires_at, p.last_request_at, p.updated_at,
        to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
        vis.id::text AS conversation_id, ct.id::text AS contact_id, ct.name, ct.phone, w.id::text AS number_id,
        COALESCE(NULLIF(w.display_name, ''), w.display_phone_number, w.phone_number_id) AS number_label
      FROM whatsapp_call_permissions p
      JOIN contacts ct ON ct.account_id = p.account_id AND ct.id = p.contact_id
      JOIN whatsapp_config w ON w.account_id = p.account_id AND w.id = p.whatsapp_config_id
      LEFT JOIN LATERAL (SELECT cv.id FROM conversations cv WHERE ${pairSql} AND ${conversationVisible('cv')}
        ORDER BY cv.whatsapp_config_id NULLS LAST, cv.created_at LIMIT 1) vis ON true
      WHERE ${Prisma.join(where, ' AND ')}
      ORDER BY p.updated_at DESC, p.id DESC LIMIT ${filter.limit + 1}`);
    const mask = await loadPhoneMask(tx, member);
    const page = rows.slice(0, filter.limit);
    const last = page[page.length - 1];
    return {
      permissions: page.map((row) => ({
        id: row.id, status: row.expired ? 'expired' : row.status as StoredStatus, is_permanent: row.is_permanent,
        expires_at: row.expires_at?.toISOString() ?? null, last_request_at: row.last_request_at?.toISOString() ?? null,
        updated_at: row.updated_at.toISOString(), conversation_id: row.conversation_id,
        contact: { id: row.contact_id, name: row.name?.trim() || null, phone: row.phone ? (mask ? String(maskContactIdentifier(row.phone)) : row.phone) : null },
        number: { id: row.number_id, label: row.number_label },
      })),
      next_cursor: rows.length > filter.limit && last ? `${last.cursor_at}|${last.id}` : null,
    };
  });
}

// ---- number settings -----------------------------------------------------------------------------------------

const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;

/** The number's automatic request and template (admins; audited with the switch and the template's name only). */
export async function setPermissionSettings(member: CallMember, configId: string, input: {
  autoRequest: boolean; templateName: string | null; templateLanguage: string | null;
}): Promise<CallingState> {
  const name = input.templateName?.trim() || null;
  const language = input.templateLanguage?.trim() || null;
  if ((name === null) !== (language === null) || (name && !TEMPLATE_NAME.test(name)) || (language && !TEMPLATE_LANGUAGE.test(language))) {
    throw new CallError('invalid_template', 400);
  }
  return withTenant(member, async (tx) => {
    const number = await getNumberConfig(tx, member.accountId, configId);
    await tx.$executeRaw`
      INSERT INTO whatsapp_call_settings (account_id, whatsapp_config_id, auto_permission_request, permission_template_name, permission_template_language, updated_by)
      VALUES (${member.accountId}::uuid, ${number.id}::uuid, ${input.autoRequest}, ${name}, ${language}, ${member.userId}::uuid)
      ON CONFLICT (account_id, whatsapp_config_id) DO UPDATE SET auto_permission_request = EXCLUDED.auto_permission_request,
        permission_template_name = EXCLUDED.permission_template_name, permission_template_language = EXCLUDED.permission_template_language,
        updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES (${member.accountId}::uuid, ${member.userId}::uuid, 'calls.permission_settings', ${number.id},
        ${JSON.stringify({ auto_request: input.autoRequest, template: name })}::jsonb)`;
    return getCallingState(tx, member.accountId, number.id);
  });
}
