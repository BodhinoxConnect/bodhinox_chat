/**
 * `calls` webhook ingest (v2.0-a, inbound only). Called by processWebhook only while WHATSAPP_CALLING_ENABLED
 * is on, in the number owner's job scope. No new call is stored unless the number is connected, is not a
 * WhatsApp Business app (coexistence) number and has calling turned on in Bodhinox. Ends and statuses of a
 * call already stored are still applied after calling is turned off or the number disconnects, so its SDP is
 * cleared when the call ends.
 *
 * Each call is one worker-role transaction: insert-on-conflict-do-nothing for a first sighting, otherwise
 * SELECT ... FOR UPDATE, the pure state machine, UPDATE, and the call alert in the same transaction, so a
 * replayed or out-of-order delivery changes nothing and alerts at most once per target.
 * v2.0-c: while outbound calling is on, our own calls (BUSINESS_INITIATED) advance the row placeCall wrote. Their first
 * event may arrive before Meta's call id was stored, so the row is also found by our id in biz_opaque_callback_data.
 * An unknown one creates nothing.
 * left-a: while calling hours are on, a new call outside the number's hours is stored straight as missed (outside_hours,
 * no SDP, no incoming alert) and a job asks Meta once to decline it. Hours that cannot be read count as open: it rings.
 * Logs carry ids and enums only: never the payload, SDP, phone number or name.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { recordUnroutableWebhook } from '@/lib/repositories/routing';
import { isNumberDisconnected } from '../numbers';
import { hasUsableIdentity } from '../wa-identity';
import type { CoexistenceContactResolver } from '../coexistence-webhooks';
import { callOpenAt, loadCallHours, type CallHoursConfig } from './call-hours';
import { callHoursEnabled, callingOutboundEnabled, CALLS_WEBHOOK_FIELD } from './flag';
import { queueHoursReject } from './hours-reject';
import { notifyCall, type CallForNotice } from './notify-call';
import { queueOrphanTerminate } from './orphan-call';
import { parseCallsChange, type ParsedCall, type ParsedCallStatus } from './parse';
import { nextCallState, outsideHoursTransition, type CallEvent, type CallPatch, type CallStateRow, type CallStatus } from './state';

export interface CallsChange {
  accountId: string;
  phoneNumberId: string;
  value: unknown;
}

export interface CallsOutcome {
  handled: boolean;
  event: string | null;
}

interface CallingNumber {
  id: string;
  user_id: string;
  /** left-a: null = takes calls at any time (also while the switch is off). */
  hours: CallHoursConfig | null;
}

/** left-a: the number's hours in a read of its own, so a failure here cannot stop the call from ringing. */
async function numberHours(accountId: string, configId: string): Promise<CallHoursConfig | null> {
  if (!callHoursEnabled()) return null;
  try {
    return await withTenant({ accountId, role: 'owner' }, (tx) => loadCallHours(tx, accountId, configId), getWorkerPrisma());
  } catch (error) {
    console.error('[calls] calling hours not read', { number: configId, error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}

/** The number, when calls for it may be stored: connected, not coexistence, calling turned on. */
async function callingNumber(accountId: string, phoneNumberId: string): Promise<CallingNumber | null> {
  const number = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const row = await tx.whatsapp_config.findFirst({
      where: { account_id: accountId, phone_number_id: phoneNumberId },
      select: { id: true, user_id: true, status: true, access_token: true, coexistence_onboarded_at: true },
    });
    if (!row || row.coexistence_onboarded_at || isNumberDisconnected(row)) return null;
    const settings = await tx.whatsapp_call_settings.findUnique({
      where: { account_id_whatsapp_config_id: { account_id: accountId, whatsapp_config_id: row.id } },
      select: { calling_enabled: true },
    });
    return settings?.calling_enabled ? { id: row.id, user_id: row.user_id } : null;
  }, getWorkerPrisma());
  return number && { ...number, hours: await numberHours(accountId, number.id) };
}

function callEvent(call: ParsedCall): CallEvent {
  if (call.direction === 'outbound' && call.event === 'connect') {
    return { type: 'answer_sdp', at: call.at, sdpAnswer: call.sdpAnswer ?? null };
  }
  return call.event === 'connect'
    ? { type: 'connect', at: call.at, sdpOffer: call.sdpOffer }
    : {
        type: 'terminate', at: call.at, metaStatus: call.metaStatus, startTime: call.startTime, endTime: call.endTime,
        durationSeconds: call.durationSeconds, errorCode: call.errorCode,
      };
}

function statusEvent(status: ParsedCallStatus): CallEvent | null {
  if (status.status === 'ACCEPTED') return { type: 'accepted', at: status.at };
  if (status.status === 'REJECTED') return { type: 'rejected', at: status.at };
  return null; // RINGING: the connect event already made the row ringing
}

type LockedCall = CallStateRow & { id: string; contact_id: string | null; conversation_id: string | null; whatsapp_config_id: string };

/** Apply a transition's patch to an existing row (worker role, inside the caller's transaction). */
export async function applyCallPatch(tx: TenantTransaction, id: string, patch: CallPatch): Promise<void> {
  await tx.whatsapp_calls.update({ where: { id }, data: { ...patch, updated_at: new Date() }, select: { id: true } });
}

/** Lock and advance an existing call; alerts on missed. Returns false when the call is unknown. */
export async function advanceCall(tx: TenantTransaction, accountId: string, metaCallId: string, event: CallEvent): Promise<boolean> {
  const rows = await tx.$queryRaw<LockedCall[]>`
    SELECT id::text AS id, direction, status, accepted_at, last_event_at, started_at, (sdp_answer IS NOT NULL) AS accept_dispatched,
      (status = 'unknown' AND ended_by IS NULL) AS closed_on_hangup,
      contact_id::text AS contact_id,
      conversation_id::text AS conversation_id, whatsapp_config_id::text AS whatsapp_config_id
    FROM whatsapp_calls WHERE account_id = ${accountId}::uuid AND meta_call_id = ${metaCallId} FOR UPDATE`;
  const row = rows[0];
  if (!row) return false;
  const transition = nextCallState({
    direction: row.direction, status: row.status as CallStatus, accepted_at: row.accepted_at, last_event_at: row.last_event_at,
    started_at: row.started_at, accept_dispatched: row.accept_dispatched, closed_on_hangup: row.closed_on_hangup,
  }, event);
  if (!transition) {
    // v2.0-c: Meta reports a call we placed as going on after it was closed here with no end seen (an unclear dial, or
    // a dial the sweep closed): nobody is on it, so end it.
    if (row.direction === 'outbound' && row.status === 'unknown' && (row.closed_on_hangup || !row.accepted_at)
      && (event.type === 'answer_sdp' || event.type === 'accepted')) await queueOrphanTerminate(tx, accountId, row.id);
    return true;
  }
  await applyCallPatch(tx, row.id, transition.patch);
  const notice: CallForNotice = {
    id: row.id, accountId, whatsappConfigId: row.whatsapp_config_id, contactId: row.contact_id, conversationId: row.conversation_id,
  };
  if (transition.becameMissed) await notifyCall(tx, { kind: 'missed', call: notice });
  return true;
}

/**
 * v2.0-c: advance one of our own calls. Meta's id is attached here when its webhook beats (or replaces, after an
 * unclear dial) the answer to our request. Returns false when the call is unknown.
 */
async function advanceOutbound(accountId: string, call: ParsedCall): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    if (call.opaque) {
      await tx.$executeRaw`
        UPDATE whatsapp_calls SET meta_call_id = ${call.id}, updated_at = now()
        WHERE account_id = ${accountId}::uuid AND id = ${call.opaque}::uuid AND direction = 'outbound'
          AND meta_call_id = 'pending/' || id::text
          AND NOT EXISTS (SELECT 1 FROM whatsapp_calls o WHERE o.account_id = ${accountId}::uuid AND o.meta_call_id = ${call.id})`;
    }
    return advanceCall(tx, accountId, call.id, callEvent(call));
  }, getWorkerPrisma());
}

async function existingConversation(tx: TenantTransaction, accountId: string, contactId: string, configId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM conversations
    WHERE account_id = ${accountId}::uuid AND contact_id = ${contactId}::uuid
      AND whatsapp_config_id = ${configId}::uuid AND channel = 'whatsapp'
    ORDER BY created_at ASC NULLS LAST, id LIMIT 1`;
  return rows[0]?.id ?? null;
}

async function ingestCall(accountId: string, number: CallingNumber, call: ParsedCall, contactId: string | null): Promise<void> {
  const event = callEvent(call);
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    // A connect older than the ring window comes back from nextCallState as missed: no SDP, no incoming alert.
    const first = nextCallState(null, event, new Date());
    if (first) {
      const declined = first.becameRinging && !!number.hours && !callOpenAt(number.hours, call.at);
      const applied = declined ? outsideHoursTransition(call.at) : first;
      const conversationId = contactId ? await existingConversation(tx, accountId, contactId, number.id) : null;
      const p = applied.patch;
      const inserted = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO whatsapp_calls (account_id, whatsapp_config_id, meta_call_id, direction, status, contact_id, conversation_id,
          started_at, ended_at, duration_seconds, meta_status, error_code, ended_by, sdp_offer, last_event_at, outside_hours)
        VALUES (${accountId}::uuid, ${number.id}::uuid, ${call.id}, 'inbound', ${p.status}, ${contactId}::uuid, ${conversationId}::uuid,
          ${p.started_at ?? call.at}, ${p.ended_at ?? null}, ${p.duration_seconds ?? null}, ${p.meta_status ?? null},
          ${p.error_code ?? null}, ${p.ended_by ?? null}, ${p.sdp_offer ?? null}, ${p.last_event_at}, ${declined})
        ON CONFLICT (account_id, meta_call_id) DO NOTHING
        RETURNING id::text AS id`;
      if (inserted[0]) {
        const notice: CallForNotice = { id: inserted[0].id, accountId, whatsappConfigId: number.id, contactId, conversationId };
        if (declined) await queueHoursReject(tx, accountId, notice.id);
        if (applied.becameRinging) await notifyCall(tx, { kind: 'incoming', call: notice });
        if (applied.becameMissed) await notifyCall(tx, { kind: 'missed', call: notice });
        return;
      }
    }
    await advanceCall(tx, accountId, call.id, event);
  }, getWorkerPrisma());
}

/** Apply statuses (and, when calling is off, terminates) to calls already stored. Never creates a call. */
async function advanceKnownCalls(accountId: string, events: { id: string; event: CallEvent }[], assertLease: () => void): Promise<boolean> {
  let matched = false;
  for (const { id, event } of events) {
    assertLease();
    const known = await withTenant({ accountId, role: 'owner' }, (tx) => advanceCall(tx, accountId, id, event), getWorkerPrisma());
    matched = matched || known;
  }
  return matched;
}

function statusEvents(statuses: ParsedCallStatus[]): { id: string; event: CallEvent }[] {
  return statuses.flatMap((status) => {
    const event = statusEvent(status);
    return event ? [{ id: status.id, event }] : [];
  });
}

export async function handleCallsChange(
  change: CallsChange,
  resolveContact: CoexistenceContactResolver,
  assertLease: () => void = () => {},
): Promise<CallsOutcome> {
  const number = await callingNumber(change.accountId, change.phoneNumberId);
  const parsed = parseCallsChange(change.value, { outbound: callingOutboundEnabled() });
  if (!number) {
    // Calling off or number unusable: never create a call, but still end the ones already stored.
    const ends = parsed.calls.filter((call) => call.event === 'terminate');
    let matched = false;
    for (const call of ends.filter((end) => end.direction === 'outbound')) {
      assertLease();
      matched = (await advanceOutbound(change.accountId, call)) || matched;
    }
    matched = (await advanceKnownCalls(change.accountId, [
      ...ends.filter((end) => end.direction === 'inbound').map((call) => ({ id: call.id, event: callEvent(call) })),
      ...statusEvents(parsed.statuses),
    ], assertLease)) || matched;
    return matched ? { handled: true, event: null } : { handled: false, event: 'CALL_NOT_ENABLED' };
  }
  const unroutable = (event: string) =>
    recordUnroutableWebhook({ field: CALLS_WEBHOOK_FIELD, phoneNumberId: change.phoneNumberId, event, reason: 'unhandled' });

  for (let i = 0; i < parsed.outbound; i++) await unroutable('CALL_OUTBOUND_UNSUPPORTED');
  for (const call of parsed.calls) {
    assertLease();
    if (call.direction === 'outbound') {
      if (!(await advanceOutbound(change.accountId, call))) await unroutable('CALL_OUTBOUND_UNKNOWN');
      continue;
    }
    let contactId: string | null = null;
    if (hasUsableIdentity(call.identity)) {
      contactId = await resolveContact(number.user_id, call.identity, `call:${call.id}`);
    } else {
      await unroutable('CALL_NO_SENDER');
    }
    await ingestCall(change.accountId, number, call, contactId);
  }
  // Statuses only advance a call we already know; they never create one.
  await advanceKnownCalls(change.accountId, statusEvents(parsed.statuses), assertLease);
  return { handled: true, event: null };
}
