/**
 * AI call state machine (pure; ca1-a). No database and no clock of its own: the caller locks the voice_calls row, stores
 * the event once, and writes the whole patch.
 *
 * ringing/dialing -> in_progress -> completed, missed or failed. Those three are final: the first definite result stays.
 * 'unknown' is written only by the sweep, when no word came. It is the one state later proof may change: a late end
 * settles it, and a late answer reopens it as in_progress while no answer time is stored. Nothing leads back to ringing
 * or dialing, so the machine never asks for a dial.
 *
 * Unlike WhatsApp calls (src/lib/whatsapp/calling/state.ts) a call left ringing is swept to unknown, not missed: the AI
 * may be talking to the caller while the app is unreachable. 'missed' must be a fact.
 */
export type VoiceStatus = 'ringing' | 'dialing' | 'in_progress' | 'completed' | 'missed' | 'failed' | 'unknown';
export type EndedBy = 'caller' | 'agent' | 'limit' | 'staff' | 'service' | 'provider' | 'sweep';

/** 'provider' means a provider status: a call record we fetched, or a signed webhook; absent means our own voice service or the app. */
type Source = 'service' | 'provider';

export type VoiceEvent =
  /** An inbound call reached the service. */
  | { type: 'arrived'; at: Date }
  /** Reserved for CA-3B. */
  | { type: 'dial_started'; at: Date }
  | { type: 'answered'; at: Date }
  | {
      type: 'ended'; at: Date; by: EndedBy; reason: string | null; answeredAt: Date | null; durationSeconds: number | null;
      source?: Source;
    }
  | { type: 'not_answered'; at: Date; code: string; source?: Source }
  | { type: 'failed'; at: Date; code: string; source?: Source }
  | { type: 'sweep_timeout'; at: Date };

/** The voice_calls columns the machine owns. A patch always carries all of them, so the repaired row is written whole. */
export interface VoiceCallPatch {
  status: VoiceStatus;
  started_at: Date;
  answered_at: Date | null;
  ended_at: Date | null;
  last_event_at: Date;
  duration_seconds: number | null;
  ended_by: EndedBy | null;
  end_reason: string | null;
}

/** The fields of an existing row the machine reads. */
export interface VoiceCallState extends VoiceCallPatch {
  direction: 'inbound' | 'outbound';
  max_call_seconds: number;
}

export interface VoiceTransition {
  patch: VoiceCallPatch;
  becameLive: boolean;
  becameFinal: boolean;
  becameMissed: boolean;
  becameUnknown: boolean;
  /** A swept call turned out to be answered and may still be running. */
  reopened: boolean;
  /** A swept call got its proven result. */
  settled: boolean;
}

// The SQL in crm_accounts_for_voice_sweep() uses the same three timeouts.
/** A call ringing this long without a word is closed as 'unknown' by the sweep. */
export const VOICE_RING_TIMEOUT_SECONDS = 90;
/** The same for an outbound call still dialing. */
export const VOICE_DIAL_TIMEOUT_SECONDS = 180;
/** An answered call is swept this long after its own max_call_seconds, counted from the answer. */
export const VOICE_END_GRACE_SECONDS = 300;

const FINAL: readonly VoiceStatus[] = ['completed', 'missed', 'failed'];

const later = (a: Date, b: Date) => (a.getTime() >= b.getTime() ? a : b);
/** A time in the future (or an invalid one) becomes now. */
const past = (value: Date, now: Date) => (value.getTime() <= now.getTime() ? value : now);

/** A length the duration_seconds CHECK accepts, in whole seconds (never 0 for a call that lasted); anything else is no duration and proves nothing. */
function duration(value: number | null): number | null {
  if (value === null || !(value >= 0 && value <= 86_400)) return null;
  return value > 0 ? Math.max(1, Math.round(value)) : 0;
}

/** What the end_reason CHECK accepts. The event row keeps the exact code. */
function reason(value: string | null): string | null {
  return value !== null && /^[a-z_]{1,40}$/.test(value) ? value : null;
}

/** Wrong clocks: no time after now, then no step before the previous one. Runs on the whole row. */
function repair(row: VoiceCallPatch, now: Date): VoiceCallPatch {
  const answeredAt = row.answered_at && later(past(row.answered_at, now), row.started_at);
  return { ...row, answered_at: answeredAt, ended_at: row.ended_at && later(past(row.ended_at, now), answeredAt ?? row.started_at) };
}

function transition(from: VoiceStatus | null, row: VoiceCallPatch, now: Date): VoiceTransition {
  const { status } = row;
  const becameFinal = FINAL.includes(status);
  return {
    patch: repair(row, now),
    becameLive: status === 'ringing' || status === 'dialing',
    becameFinal,
    becameMissed: status === 'missed',
    becameUnknown: status === 'unknown',
    reopened: from === 'unknown' && status === 'in_progress',
    settled: from === 'unknown' && becameFinal,
  };
}

/** No row yet: a call starts, or a provider status (a call record we fetched, or a signed webhook) reports one our service never saw. Everything else is refused. */
function firstState(event: VoiceEvent, now: Date): VoiceTransition | null {
  const at = past(event.at, now);
  const live: VoiceCallPatch = {
    status: 'ringing', started_at: at, answered_at: null, ended_at: null, last_event_at: at, duration_seconds: null,
    ended_by: null, end_reason: null,
  };
  switch (event.type) {
    case 'arrived':
      return transition(null, live, now);
    case 'dial_started':
      return transition(null, { ...live, status: 'dialing' }, now);
    case 'not_answered':
      if (event.source !== 'provider') return null;
      return transition(null, { ...live, status: 'missed', ended_at: at, ended_by: 'provider', end_reason: reason(event.code) }, now);
    case 'ended':
    case 'failed':
      if (event.source !== 'provider') return null;
      return transition(null, { ...live, status: 'failed', ended_at: at, ended_by: 'provider', end_reason: 'service_never_joined' }, now);
    case 'answered':
    case 'sweep_timeout':
      return null;
  }
}

/**
 * The change an event makes to a call, or null when the status stays (or, without a row, when the event is refused).
 * The caller still stores an event that changed nothing, with applied = false. `clock` is the time when it is applied.
 */
export function nextVoiceState(current: VoiceCallState | null, event: VoiceEvent, clock: Date): VoiceTransition | null {
  if (!current) return firstState(event, clock);
  const { status: from, answered_at: answeredAt } = current;
  if (FINAL.includes(from)) return null;
  // A stored time has passed, even when this server's clock is behind the one that stored it: it is never lowered
  // (turn times count from started_at).
  const now = [current.started_at, answeredAt ?? clock, current.last_event_at].reduce(later, clock);

  const at = past(event.at, now);
  const row: VoiceCallPatch = {
    status: from, started_at: current.started_at, answered_at: answeredAt, ended_at: current.ended_at,
    last_event_at: later(current.last_event_at, at), duration_seconds: current.duration_seconds,
    ended_by: current.ended_by, end_reason: current.end_reason,
  };
  // How a call nobody answered ends. A swept call no longer shows whether it was ringing or dialing; its direction does.
  const unanswered = from === 'dialing' || (from === 'unknown' && current.direction === 'outbound') ? 'failed' : 'missed';

  switch (event.type) {
    case 'arrived':
    case 'dial_started':
      return null;
    case 'answered':
      if (from === 'in_progress' || answeredAt) return null;
      return transition(from, {
        ...row, status: 'in_progress', answered_at: at, ended_at: null, duration_seconds: null, ended_by: null, end_reason: null,
      }, now);
    case 'ended': {
      const seconds = duration(event.durationSeconds);
      const end = { ...row, ended_at: at, ended_by: event.by, end_reason: reason(event.reason) };
      const reported = event.answeredAt && Number.isFinite(event.answeredAt.getTime()) ? event.answeredAt : null;
      const proven = answeredAt ?? reported ?? (seconds ? new Date(at.getTime() - seconds * 1000) : null);
      if (!proven) return transition(from, { ...end, status: unanswered, duration_seconds: null }, now);
      // Voice minutes add this column up. It holds only what our service measured (a provider's length has its own column),
      // and never more than the call could last before the sweep closes it.
      const measured = event.source === 'provider' || seconds === null ? null : Math.min(seconds, current.max_call_seconds + VOICE_END_GRACE_SECONDS);
      return transition(from, { ...end, status: 'completed', answered_at: proven, duration_seconds: measured }, now);
    }
    case 'not_answered':
      // A contradiction once the call was answered: the answer stays.
      if (answeredAt) return null;
      return transition(from, {
        ...row, status: unanswered, ended_at: at, duration_seconds: null, ended_by: event.source ?? 'service', end_reason: reason(event.code),
      }, now);
    case 'failed':
      return transition(from, {
        ...row, status: 'failed', ended_at: at, ended_by: event.source ?? 'service', end_reason: reason(event.code),
      }, now);
    case 'sweep_timeout': {
      if (from === 'unknown') return null;
      const since = from === 'in_progress' ? answeredAt ?? current.started_at : current.started_at;
      const limit = from === 'ringing' ? VOICE_RING_TIMEOUT_SECONDS
        : from === 'dialing' ? VOICE_DIAL_TIMEOUT_SECONDS : current.max_call_seconds + VOICE_END_GRACE_SECONDS;
      if (at.getTime() - since.getTime() < limit * 1000) return null;
      return transition(from, { ...row, status: 'unknown', ended_at: at, ended_by: 'sweep', end_reason: 'no_word' }, now);
    }
  }
}
