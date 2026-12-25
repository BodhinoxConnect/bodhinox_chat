/**
 * WhatsApp call state machine (pure; v2.0-a, inbound only).
 *
 * Status rank: ringing/dialing 0, accepted 1, terminal (completed, missed, rejected, failed, unknown) 2.
 * A transition is applied only when the rank strictly increases and terminal is final, so replays and
 * out-of-order deliveries change nothing. SDP is stored only when a row is first written on a fresh
 * `connect` and is cleared by every terminal patch. A `connect` first seen after the ring window (a late
 * or replayed delivery) is written straight away as missed, without SDP.
 *
 * v2.0-b (answering in the inbox): a terminate counts as answered when the row was accepted, or when an accept was
 * dispatched from the inbox and Meta's terminate carries a start time or a duration (only picked-up calls have them),
 * so an accept whose result was unclear settles as completed with accepted_at from the terminate. Without a dispatched
 * accept that evidence is ignored and the call is missed.
 * A call closed because Meta refused the member's hang-up (closed_on_hangup: 'unknown', ended_by NULL) is the one
 * terminal row a terminate may still settle, so a late webhook fills in the real end. Every missed or rejected patch clears answered_by (a claimer who
 * never connected is not "who answered"). A ringing row whose accept was dispatched to Meta (accept_dispatched,
 * i.e. sdp_answer set) is never swept as missed: it is closed as 'unknown' after ACCEPTED_CAP_SECONDS, without an alert.
 *
 * v2.0-c (calling the customer): a row with direction 'outbound' is created by placeCall as 'dialing', never by a
 * webhook. It stores Meta's SDP answer once while open (the ACCEPTED status may be delivered first), is never 'missed' (unanswered or cancelled = 'failed',
 * declined = 'rejected') and keeps answered_by, the member who placed it. A dial with no outcome after
 * DIAL_TIMEOUT_SECONDS is closed as 'unknown'.
 *
 * left-a (calling hours): a call first seen outside the number's hours is written straight as missed by
 * outsideHoursTransition, never ringing and never with SDP. nextCallState does not know about hours.
 */
export type CallStatus = 'ringing' | 'accepted' | 'completed' | 'missed' | 'rejected' | 'failed' | 'dialing' | 'unknown';

export const CALL_STATUS_RANK: Record<CallStatus, number> = {
  ringing: 0, dialing: 0, accepted: 1, completed: 2, missed: 2, rejected: 2, failed: 2, unknown: 2,
};

/** A ringing call older than this is closed as missed by the sweep. */
export const RING_TIMEOUT_SECONDS = 90;

/** An accepted call whose end never arrived is closed as 'unknown' by the sweep after this long. */
export const ACCEPTED_CAP_SECONDS = 4 * 60 * 60;

/** v2.0-c: an outbound call still dialing after this long is closed as 'unknown' by the sweep. */
export const DIAL_TIMEOUT_SECONDS = 180;

export type CallEvent =
  | { type: 'connect'; at: Date; sdpOffer: string | null }
  | { type: 'accepted'; at: Date }
  | { type: 'rejected'; at: Date }
  | {
      type: 'terminate'; at: Date; metaStatus: 'COMPLETED' | 'FAILED' | null;
      startTime: Date | null; endTime: Date | null; durationSeconds: number | null; errorCode: number | null;
    }
  | { type: 'sweep_timeout'; at: Date }
  /** v2.0-c: the customer's side of an outbound call answered the offer (their phone may still be ringing). */
  | { type: 'answer_sdp'; at: Date; sdpAnswer: string | null };

/** The fields of an existing row the machine reads. */
export interface CallStateRow {
  /** v2.0-c: absent means inbound. */
  direction?: 'inbound' | 'outbound';
  status: CallStatus;
  accepted_at: Date | null;
  last_event_at: Date;
  /** v2.0-b: when the call started (the sweep's cap for a dispatched accept). */
  started_at?: Date;
  /** v2.0-b: an agent's accept was sent to Meta (sdp_answer is set while ringing). */
  accept_dispatched?: boolean;
  /** v2.0-b: closed as unknown after a refused hang-up (ended_by NULL); only a terminate may still settle it. */
  closed_on_hangup?: boolean;
}

/** Columns a transition writes (snake_case = whatsapp_calls columns). */
export interface CallPatch {
  status: CallStatus;
  last_event_at: Date;
  started_at?: Date;
  accepted_at?: Date;
  ended_at?: Date;
  duration_seconds?: number | null;
  meta_status?: 'COMPLETED' | 'FAILED' | null;
  error_code?: number | null;
  ended_by?: 'webhook' | 'sweep';
  sdp_offer?: string | null;
  sdp_answer?: string | null;
  /** v2.0-b: cleared on every missed or rejected patch. */
  answered_by?: null;
}

export interface CallTransition {
  patch: CallPatch;
  becameRinging: boolean;
  becameMissed: boolean;
}

const later = (a: Date, b: Date) => (a.getTime() >= b.getTime() ? a : b);

function duration(value: number | null): number | null {
  return value !== null && Number.isInteger(value) && value >= 0 && value <= 86_400 ? value : null;
}

function terminatePatch(event: Extract<CallEvent, { type: 'terminate' }>, status: CallStatus, lastEventAt: Date): CallPatch {
  return {
    status, last_event_at: lastEventAt, ended_at: event.endTime ?? event.at,
    duration_seconds: duration(event.durationSeconds), meta_status: event.metaStatus, error_code: event.errorCode,
    ended_by: 'webhook', sdp_offer: null, sdp_answer: null,
  };
}

function result(patch: CallPatch, wasRinging: boolean, wasMissed: boolean): CallTransition {
  return { patch, becameRinging: !wasRinging && patch.status === 'ringing', becameMissed: !wasMissed && patch.status === 'missed' };
}

/** v2.0-c: the same for an existing outbound row. */
function nextOutboundState(current: CallStateRow, event: CallEvent): CallTransition | null {
  const reopened = current.status === 'unknown' && current.closed_on_hangup === true && event.type === 'terminate';
  if (CALL_STATUS_RANK[current.status] >= 2 && !reopened) return null;
  const lastEventAt = later(current.last_event_at, event.at);
  const ended = { ended_at: event.at, sdp_offer: null, sdp_answer: null, last_event_at: lastEventAt };
  const dialing = current.status === 'dialing';
  let patch: CallPatch | null = null;
  switch (event.type) {
    case 'answer_sdp':
      // The one patch that keeps the status; accept_dispatched means an answer is already stored.
      if ((dialing || current.status === 'accepted') && event.sdpAnswer && !current.accept_dispatched) {
        patch = { status: current.status, sdp_answer: event.sdpAnswer, last_event_at: lastEventAt };
      }
      break;
    case 'accepted':
      if (dialing) patch = { status: 'accepted', accepted_at: event.at, last_event_at: lastEventAt };
      break;
    case 'rejected':
      if (dialing) patch = { ...ended, status: 'rejected', ended_by: 'webhook' };
      break;
    case 'terminate': {
      const answered = current.status === 'accepted' || current.accepted_at !== null
        || event.startTime !== null || (event.durationSeconds ?? 0) > 0;
      patch = terminatePatch(event, answered && event.metaStatus !== 'FAILED' ? 'completed' : 'failed', lastEventAt);
      if (answered && current.accepted_at === null) patch.accepted_at = event.startTime ?? event.at;
      break;
    }
    case 'sweep_timeout': {
      const since = dialing ? current.started_at : current.accepted_at ?? current.started_at;
      const cap = dialing ? DIAL_TIMEOUT_SECONDS : ACCEPTED_CAP_SECONDS;
      if (since && event.at.getTime() - since.getTime() >= cap * 1000) patch = { ...ended, status: 'unknown', ended_by: 'sweep' };
      break;
    }
    case 'connect':
      break;
  }
  return patch && { patch, becameRinging: false, becameMissed: false };
}

/** left-a: a new inbound call outside the number's calling hours: missed the moment it came in. */
export function outsideHoursTransition(at: Date): CallTransition {
  return result({
    status: 'missed', started_at: at, ended_at: at, ended_by: 'webhook', sdp_offer: null, sdp_answer: null,
    answered_by: null, last_event_at: at,
  }, false, false);
}

/**
 * The change an event makes to a call, or null when it changes nothing. `now` is the clock when the event
 * is applied; it only matters for a first-sighting connect.
 */
export function nextCallState(current: CallStateRow | null, event: CallEvent, now: Date = new Date()): CallTransition | null {
  if (!current) {
    // First sighting: only connect and terminate create a row; statuses and the sweep need one.
    if (event.type === 'connect') {
      if (now.getTime() - event.at.getTime() > RING_TIMEOUT_SECONDS * 1000) {
        // Too old to be ringing now: record it as missed, never alert as incoming, never keep its SDP.
        const endedAt = new Date(event.at.getTime() + RING_TIMEOUT_SECONDS * 1000);
        return result({
          status: 'missed', started_at: event.at, ended_at: endedAt, ended_by: 'sweep', sdp_offer: null, sdp_answer: null,
          answered_by: null, last_event_at: event.at,
        }, false, false);
      }
      return result({ status: 'ringing', started_at: event.at, last_event_at: event.at, sdp_offer: event.sdpOffer }, false, false);
    }
    if (event.type === 'terminate') {
      // Never seen ringing: an unanswered inbound call is missed whatever Meta's status says.
      return result({ ...terminatePatch(event, 'missed', event.at), started_at: event.startTime ?? event.at, answered_by: null }, false, false);
    }
    return null;
  }
  if (current.direction === 'outbound') return nextOutboundState(current, event);
  const rank = CALL_STATUS_RANK[current.status];
  const reopened = current.status === 'unknown' && current.closed_on_hangup === true && event.type === 'terminate';
  if (rank >= 2 && !reopened) return null;
  const lastEventAt = later(current.last_event_at, event.at);
  let next: CallPatch | null = null;
  switch (event.type) {
    case 'connect':
      return null; // already known; SDP is stored only on insert
    case 'accepted':
      if (current.status === 'ringing') next = { status: 'accepted', accepted_at: event.at, last_event_at: lastEventAt };
      break;
    case 'rejected':
      if (current.status === 'ringing') {
        next = {
          status: 'rejected', ended_at: event.at, ended_by: 'webhook', sdp_offer: null, sdp_answer: null, answered_by: null,
          last_event_at: lastEventAt,
        };
      }
      break;
    case 'terminate': {
      // Only a picked-up call has a start time or a duration on its terminate (Meta), so either one settles an
      // accept whose result was unclear. A hang-up is only ever sent after an accept was dispatched.
      const answered = current.status === 'accepted' || current.accepted_at !== null
        || ((current.accept_dispatched === true || reopened) && (event.startTime !== null || (event.durationSeconds ?? 0) > 0));
      if (!answered) {
        next = { ...terminatePatch(event, 'missed', lastEventAt), answered_by: null };
        break;
      }
      next = terminatePatch(event, event.metaStatus === 'FAILED' ? 'failed' : 'completed', lastEventAt);
      if (current.accepted_at === null) next.accepted_at = event.startTime ?? event.at;
      break;
    }
    case 'sweep_timeout':
      if (current.status === 'ringing' && current.accept_dispatched) {
        // An accept went to Meta with an unclear result: never "missed". Wait for its terminate up to the cap.
        const since = current.accepted_at ?? current.started_at;
        if (since && event.at.getTime() - since.getTime() >= ACCEPTED_CAP_SECONDS * 1000) {
          next = { status: 'unknown', ended_at: event.at, ended_by: 'sweep', sdp_offer: null, sdp_answer: null, last_event_at: lastEventAt };
        }
      } else if (current.status === 'ringing') {
        next = {
          status: 'missed', ended_at: event.at, ended_by: 'sweep', sdp_offer: null, sdp_answer: null, answered_by: null,
          last_event_at: lastEventAt,
        };
      } else if (current.status === 'accepted'
        && (!current.accepted_at || event.at.getTime() - current.accepted_at.getTime() >= ACCEPTED_CAP_SECONDS * 1000)) {
        // Answered but its end never arrived: the outcome is unknown, and no alert is sent.
        next = { status: 'unknown', ended_at: event.at, ended_by: 'sweep', sdp_offer: null, sdp_answer: null, last_event_at: lastEventAt };
      }
      break;
  }
  if (!next || (CALL_STATUS_RANK[next.status] <= rank && !reopened)) return null;
  return result(next, current.status === 'ringing', false);
}
