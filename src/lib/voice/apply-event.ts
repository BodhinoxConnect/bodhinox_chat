/**
 * Stores one event of a call and applies the state machine to it (ca1-b, design 11). Used by `finish`, by a refused
 * claim, and by the later voice batches (sweep, Plivo's status, browser tests).
 *
 * THE CALLER HOLDS THE CALL LOCK: `call` is the voice_calls row locked in this transaction, so what is decided from it
 * cannot change before the write. Nothing is locked here.
 *
 * An event is stored once per call and key. A repeat changes nothing, whatever it says.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { nextVoiceState, type VoiceEvent, type VoiceTransition } from '@/lib/voice/state';
import { callEndedTx } from './call-ended';
import type { LockedCall } from './call-tokens';
import { queuePostcallTx } from './postcall-queue';

export interface ApplyVoiceEventOptions {
  /** Once per call, with the sender as its prefix: svc:, app:, plivo:, sweep:. */
  key: string;
  source: 'service' | 'provider' | 'app' | 'sweep';
  /** What the event row calls it, when that is not the machine's own name of the event. */
  kind?: string;
  /** Stored as value_ms. */
  valueMs?: number | null;
  /** Stored in place of the event's own code or reason. */
  code?: string | null;
  now?: Date;
}

export interface AppliedVoiceEvent {
  /** False for a key this call already has; nothing was written then. */
  stored: boolean;
  /** What the event changed, or null when the call stays as it was. */
  transition: VoiceTransition | null;
  /** The call as it is now stored. */
  call: LockedCall;
}

export async function applyVoiceEvent(tx: TenantTransaction, call: LockedCall, event: VoiceEvent, options: ApplyVoiceEventOptions): Promise<AppliedVoiceEvent> {
  const now = options.now ?? new Date();
  const transition = nextVoiceState(call, event, now);
  const own = 'code' in event ? event.code : event.type === 'ended' ? event.reason : null;
  const code = options.code === undefined ? own : options.code;
  const inserted = await tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, code, value_ms, applied, occurred_at)
    VALUES(${call.account_id}::uuid, ${call.id}::uuid, ${options.key}, ${options.kind ?? event.type}, ${options.source}, ${code}::text,
      ${options.valueMs ?? null}::int, ${transition !== null}::boolean, ${event.at}::timestamptz)
    ON CONFLICT DO NOTHING`;
  if (inserted !== 1) return { stored: false, transition: null, call };
  if (!transition) return { stored: true, transition, call };
  const { patch } = transition;
  await tx.$executeRaw`UPDATE voice_calls SET status = ${patch.status}, started_at = ${patch.started_at}::timestamptz, answered_at = ${patch.answered_at}::timestamptz,
      ended_at = ${patch.ended_at}::timestamptz, last_event_at = ${patch.last_event_at}::timestamptz, duration_seconds = ${patch.duration_seconds}::int,
      ended_by = ${patch.ended_by}, end_reason = ${patch.end_reason}
    WHERE account_id = ${call.account_id}::uuid AND id = ${call.id}::uuid`;
  // An ended call that needs no proof, or has it, is read for its summary and fields (ca2-a), and told to webhooks and the CRM (ca2-e).
  if (patch.ended_at) {
    await queuePostcallTx(tx, call.account_id, call.id);
    await callEndedTx(tx, call.account_id, call.id);
  }
  return { stored: true, transition, call: { ...call, ...patch } };
}
