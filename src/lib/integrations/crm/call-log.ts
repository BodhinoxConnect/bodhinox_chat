// Finished and missed calls as one call activity on the linked CRM record: WhatsApp calls (v2.1-j) and AI phone calls (ca2-e).
//
// The job comes from the whatsapp_calls_crm_call_log trigger (ids only) when a call first reaches an end state, and runs 2 minutes later.
// For an AI phone call src/lib/voice queues the same job once the call has ended and is confirmed; it is checked again here. A browser test
// and an AI call that is also a WhatsApp call (its WhatsApp row is logged) never become an activity. Each kind has its own switch.
// Metadata only: direction, outcome, time and length, plus a link to the chat (AI phone call: the call) in Bodhinox. Never the phone number,
// a staff name, a transcript, a summary, that captured fields exist, the Meta call id or the SDP. Only the record already linked in this
// workspace is written to: nobody is looked up or created.
// The "recording link" is that signed-in app link with one line of text. CrmCall.recordingUrl is never set: HubSpot's hs_call_recording_url
// expects an audio file it fetches itself, and our recordings are private storage objects that a signed URL would leak.
// One activity per call per connection: the job's dedupe key, crm_sync_log's (connection_id, dedupe_key) and dispatchOnce. A timeout or a
// 5xx leaves it 'unknown' for an admin; it is never re-sent by itself.
import { Prisma } from '@prisma/client';
import { appOrigin } from '@/lib/auth/csrf';
import { suspensionReason } from '@/lib/billing/suspension';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { voiceProvenSql } from '@/lib/voice/confirmation';
import { voiceAgentEnabled } from '@/lib/voice/flag';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { crmWorkerTx, withCrmSession } from './connection';
import { writeCrmLog, type LogRef } from './log';
import type { CrmConnectionStatus, CrmProvider } from './providers';
import { crmLogCode } from './push-contact';
import type { JobTurn } from './sync-queue';
import { CrmError, definitelyNotSent, type CrmCall } from './types';

/** dispatchOnce puts the workspace id in front. Read back by the log's retry and by the needs-review list (ref2 = the call). */
export const callLogIntent = (connectionId: string, callId: string) => `crm:${connectionId}:${callId}:call_log`;

export interface CallLogCall {
  direction: string; status: string; conversation_id: string | null; started_at: Date; accepted_at: Date | null; ended_at: Date | null;
  duration_seconds: number | null;
  /** An AI phone call. */
  phone?: true;
}

const OUTCOMES: Record<string, string> = { completed: 'answered', missed: 'missed', rejected: 'declined', failed: 'failed', unknown: 'unclear' };
const length = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** The call's place in the inbox; null when the app address is not configured. */
export function callChatLink(conversationId: string | null): string | null {
  try {
    return conversationId ? `${appOrigin()}/inbox?c=${conversationId}` : `${appOrigin()}/inbox/calls`;
  } catch {
    return null;
  }
}

/** The AI phone call's page; null as above. */
export function callPageLink(callId: string): string | null {
  const list = callChatLink(null);
  return list && `${list}/ai/${callId}`;
}

/** The activity for one call. Fixed English, metadata only; recordingUrl is never set (see the header). */
export function buildCrmCall(call: CallLogCall, options: { recording: boolean; chatUrl: string | null }): CrmCall {
  const answered = call.accepted_at !== null;
  const inbound = call.direction === 'inbound';
  const durationSeconds = !answered ? 0 : call.duration_seconds ?? (call.ended_at && call.accepted_at
    ? Math.max(0, Math.round((call.ended_at.getTime() - call.accepted_at.getTime()) / 1000)) : 0);
  const [kind, place] = call.phone ? ['phone call', 'call'] : ['WhatsApp call', 'chat'];
  const title = inbound ? `${answered ? 'Incoming' : 'Missed'} ${kind}` : `Outgoing ${kind}${answered ? '' : ', not answered'}`;
  const lines = [
    `Outcome: ${answered ? 'answered' : OUTCOMES[call.status] ?? 'unclear'}`,
    ...(answered ? [`Length: ${length(Math.max(0, Math.round(durationSeconds)))}`] : []),
    ...(options.chatUrl ? [`Open the ${place}: ${options.chatUrl}`] : []),
    ...(options.recording ? [`Recording: play it ${call.phone ? 'on the call page' : 'in the chat'} in Bodhinox (sign-in needed)`] : []),
  ];
  return { at: call.started_at, direction: inbound ? 'inbound' : 'outbound', durationSeconds, completed: answered, title, text: lines.join('\n') };
}

interface Found {
  call: CallLogCall & { contact_id: string | null };
  log_calls: boolean; call_recording_links: boolean;
  link: { external_object: string; external_id: string } | undefined;
  intent: { status: string } | undefined;
  own_status: string | null;
  paused: unknown;
  recording: boolean;
}

export async function logCallToCrm(input: {
  accountId: string; connectionId: string; callId: string; provider: CrmProvider; status: CrmConnectionStatus; turn: JobTurn;
}): Promise<void> {
  // Both kinds of calls switched off: nothing is called and no row is written.
  if (!callingEnabled() && !voiceAgentEnabled()) return;
  const { accountId, connectionId, callId } = input;
  const key = callLogIntent(connectionId, callId);
  const dedupeKey = `call_log:${callId}`;

  const found = await crmWorkerTx(accountId, async (tx): Promise<Found | null> => {
    const [whatsapp] = await tx.$queryRaw<Found['call'][]>`SELECT direction, status, contact_id::text AS contact_id,
        conversation_id::text AS conversation_id, started_at, accepted_at, ended_at, duration_seconds
      FROM whatsapp_calls WHERE account_id=${accountId}::uuid AND id=${callId}::uuid`;
    // The same for a kind that is switched off.
    if (whatsapp && !callingEnabled()) return null;
    const [voice] = whatsapp || !voiceAgentEnabled() ? [] : await tx.$queryRaw<Found['call'][]>`SELECT v.direction, v.status, v.contact_id::text AS contact_id,
        v.conversation_id::text AS conversation_id, v.started_at, v.answered_at AS accepted_at, v.ended_at, v.duration_seconds
      FROM voice_calls v WHERE v.account_id=${accountId}::uuid AND v.id=${callId}::uuid AND v.channel <> 'web_test' AND v.whatsapp_call_id IS NULL
        AND v.ended_at IS NOT NULL AND ${voiceProvenSql('v')}`;
    const call = whatsapp ?? (voice && { ...voice, phone: true as const });
    const [connection] = await tx.$queryRaw<{ log_calls: boolean; call_recording_links: boolean }[]>`SELECT log_calls, call_recording_links
      FROM crm_connections WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
    if (!call || !call.contact_id || !connection) return null;
    const [link] = await tx.$queryRaw<{ external_object: string; external_id: string }[]>`SELECT external_object, external_id FROM crm_record_links
      WHERE account_id=${accountId}::uuid AND connection_id=${connectionId}::uuid AND contact_id=${call.contact_id}::uuid`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`}`;
    // This job's own log row outlives the job and the intent (both purged after 30 days): a call already logged is never logged again.
    const [own] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM crm_sync_log
      WHERE account_id=${accountId}::uuid AND connection_id=${connectionId}::uuid AND dedupe_key=${dedupeKey}`;
    const paused = await suspensionReason(tx, accountId);
    let recording = false;
    if (connection.call_recording_links) {
      const [r] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT EXISTS (SELECT 1 FROM ${call.phone ? Prisma.sql`voice_call_recordings` : Prisma.sql`whatsapp_call_recordings`}
        WHERE account_id=${accountId}::uuid AND call_id=${callId}::uuid AND status <> 'failed') AS ok`;
      recording = r?.ok ?? false;
    }
    return { call, ...connection, link, intent, own_status: own?.status ?? null, paused, recording };
  });
  // The call is gone, is not confirmed, or has no contact: there is no person to log it under.
  if (!found || !found.call.contact_id) return;
  const { call, link, intent } = found;
  if (found.own_status === 'done' && (!intent || intent.status === 'accepted')) return;
  const ref: LogRef = { accountId, connectionId, kind: 'call_log', dedupeKey, subjectId: callId, contactId: call.contact_id };
  if (input.status !== 'active') return writeCrmLog(ref, 'failed', 'reconnect_needed');
  if (found.paused) return writeCrmLog(ref, 'skipped', 'workspace_paused');
  if (!found.log_calls) return writeCrmLog(ref, 'skipped', 'turned_off');
  if (!link) return writeCrmLog(ref, 'skipped', 'not_linked');
  if (intent && (intent.status === 'unknown' || intent.status === 'dispatching')) {
    await writeCrmLog(ref, 'unknown', 'outcome_unknown');
    throw new UncertainDispatchError();
  }
  const crmCall = buildCrmCall(call, { recording: found.call_recording_links && found.recording,
    chatUrl: call.phone ? callPageLink(callId) : callChatLink(call.conversation_id) });
  await writeCrmLog(ref, 'working');

  try {
    const refused: { error?: CrmError } = {};
    try {
      await dispatchOnce(accountId, key, async () => {
        try {
          return await withCrmSession(accountId, connectionId, (adapter, session) =>
            adapter.logCall(session, link.external_object, link.external_id, crmCall));
        } catch (error) {
          if (!(error instanceof CrmError) || !definitelyNotSent(error)) throw error;
          refused.error = error;
          throw new NotDispatchedError(error.code);
        }
      }, { retryRejected: true });
    } catch (error) {
      throw error instanceof NotDispatchedError && refused.error ? refused.error : error;
    }
    await crmWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE crm_connections SET last_synced_at=now()
      WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`);
    // The record, not the activity: the log's link opens the person.
    await writeCrmLog(ref, 'done', null, link.external_id);
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      console.warn('[crm] outcome unknown', { provider: input.provider, kind: 'call_log', connectionId });
      await writeCrmLog(ref, 'unknown', 'outcome_unknown');
      throw error;
    }
    if (!(error instanceof CrmError)) throw error;
    const code = crmLogCode(error);
    console.warn('[crm] not sent', { provider: input.provider, kind: 'call_log', connectionId, code });
    // Worth another attempt later; the last one leaves the reason in the log.
    if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && input.turn.attempts < input.turn.maxAttempts) throw error;
    await writeCrmLog(ref, 'failed', code);
  }
}
