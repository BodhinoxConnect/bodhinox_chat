import { describe, expect, it } from 'vitest';
import { ACCEPTED_CAP_SECONDS, DIAL_TIMEOUT_SECONDS, nextCallState, outsideHoursTransition, RING_TIMEOUT_SECONDS, type CallEvent, type CallStateRow, type CallStatus } from './state';

const t0 = new Date('2027-01-29T10:00:00Z');
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const row = (status: CallStatus, extra: Partial<CallStateRow> = {}): CallStateRow => ({ status, accepted_at: null, last_event_at: t0, ...extra });
const connect = (s = 0, sdpOffer: string | null = 'v=0'): CallEvent => ({ type: 'connect', at: at(s), sdpOffer });
const terminate = (s = 30, metaStatus: 'COMPLETED' | 'FAILED' | null = 'COMPLETED'): CallEvent => ({
  type: 'terminate', at: at(s), metaStatus, startTime: at(0), endTime: at(s), durationSeconds: s, errorCode: null,
});
/** Meta's terminate for a call nobody picked up: no start time, no duration. */
const unanswered = (s = 30, metaStatus: 'COMPLETED' | 'FAILED' | null = 'COMPLETED'): CallEvent => ({
  type: 'terminate', at: at(s), metaStatus, startTime: null, endTime: at(s), durationSeconds: null, errorCode: null,
});
const TERMINAL: CallStatus[] = ['completed', 'missed', 'rejected', 'failed', 'unknown'];

describe('nextCallState', () => {
  it('connect with no row makes a ringing row holding the SDP offer', () => {
    const next = nextCallState(null, connect(), at(5));
    expect(next).toEqual({ patch: { status: 'ringing', started_at: t0, last_event_at: t0, sdp_offer: 'v=0' }, becameRinging: true, becameMissed: false });
  });

  it('a connect first seen after the ring window is recorded as missed, without SDP or an incoming alert', () => {
    const next = nextCallState(null, connect(), at(600));
    expect(next).toEqual({
      patch: {
        status: 'missed', started_at: t0, ended_at: at(RING_TIMEOUT_SECONDS), ended_by: 'sweep', sdp_offer: null, sdp_answer: null,
        answered_by: null, last_event_at: t0,
      },
      becameRinging: false, becameMissed: true,
    });
    expect(nextCallState(null, connect(), at(RING_TIMEOUT_SECONDS))?.patch.status).toBe('ringing');
  });

  it('ringing -> accepted sets accepted_at', () => {
    const next = nextCallState(row('ringing'), { type: 'accepted', at: at(5) });
    expect(next?.patch).toEqual({ status: 'accepted', accepted_at: at(5), last_event_at: at(5) });
    expect(next?.becameRinging).toBe(false);
    expect(next?.becameMissed).toBe(false);
  });

  it('ringing -> rejected ends the call and drops SDP', () => {
    const next = nextCallState(row('ringing'), { type: 'rejected', at: at(4) });
    expect(next?.patch).toMatchObject({ status: 'rejected', ended_at: at(4), ended_by: 'webhook', sdp_offer: null, sdp_answer: null, answered_by: null });
    expect(next?.becameMissed).toBe(false);
  });

  it('ringing -> missed on a terminate without start time or duration, whatever Meta says; answered_by cleared', () => {
    for (const status of ['COMPLETED', 'FAILED', null] as const) {
      const next = nextCallState(row('ringing'), unanswered(20, status));
      expect(next?.patch).toMatchObject({
        status: 'missed', ended_by: 'webhook', sdp_offer: null, sdp_answer: null, duration_seconds: null, answered_by: null,
      });
      expect(next?.becameMissed).toBe(true);
    }
    const zero = nextCallState(row('ringing'), { ...(unanswered(20) as Extract<CallEvent, { type: 'terminate' }>), durationSeconds: 0 });
    expect(zero?.patch.status).toBe('missed');
  });

  it('v2.0-b: a terminate with a start time or a duration settles a ringing row as answered', () => {
    const withStart = nextCallState(row('ringing', { accept_dispatched: true }), terminate(60));
    expect(withStart?.patch).toMatchObject({ status: 'completed', accepted_at: t0, duration_seconds: 60, sdp_offer: null, sdp_answer: null });
    expect(withStart?.patch).not.toHaveProperty('answered_by');
    expect(withStart?.becameMissed).toBe(false);
    const durationOnly = nextCallState(row('ringing', { accept_dispatched: true }), { ...(unanswered(45) as Extract<CallEvent, { type: 'terminate' }>), durationSeconds: 12 });
    expect(durationOnly?.patch).toMatchObject({ status: 'completed', accepted_at: at(45), duration_seconds: 12 });
    expect(nextCallState(row('ringing', { accept_dispatched: true }), terminate(60, 'FAILED'))?.patch).toMatchObject({ status: 'failed', accepted_at: t0 });
    // An accepted row keeps its own accepted_at.
    expect(nextCallState(row('accepted', { accepted_at: at(3) }), terminate(60))?.patch).not.toHaveProperty('accepted_at');
  });

  it('accepted -> completed, or failed when Meta says FAILED', () => {
    const accepted = row('accepted', { accepted_at: at(5) });
    expect(nextCallState(accepted, terminate(60, 'COMPLETED'))?.patch).toMatchObject({ status: 'completed', ended_at: at(60), meta_status: 'COMPLETED' });
    expect(nextCallState(accepted, terminate(60, 'FAILED'))?.patch).toMatchObject({ status: 'failed', meta_status: 'FAILED' });
    expect(nextCallState(accepted, terminate(60))?.becameMissed).toBe(false);
  });

  it('rejected stays rejected on terminate', () => {
    expect(nextCallState(row('rejected'), terminate())).toBeNull();
  });

  it('terminate first records a missed call without SDP; a later connect changes nothing', () => {
    const first = nextCallState(null, terminate(30));
    expect(first?.patch).toMatchObject({ status: 'missed', started_at: t0, sdp_offer: null, sdp_answer: null });
    expect(first).toMatchObject({ becameRinging: false, becameMissed: true });
    expect(nextCallState(row('missed'), connect(0, 'v=0 late offer'))).toBeNull();
  });

  it('duplicate connect and duplicate terminate are no-ops', () => {
    expect(nextCallState(row('ringing'), connect())).toBeNull();
    expect(nextCallState(row('accepted'), connect())).toBeNull();
    expect(nextCallState(row('completed'), terminate())).toBeNull();
    expect(nextCallState(row('missed'), terminate())).toBeNull();
  });

  it('any event after a terminal status is ignored, older timestamps included', () => {
    const events: CallEvent[] = [connect(-100), { type: 'accepted', at: at(-50) }, { type: 'rejected', at: at(-50) }, terminate(-10), { type: 'sweep_timeout', at: at(500) }];
    for (const status of TERMINAL) for (const event of events) expect(nextCallState(row(status), event)).toBeNull();
  });

  it('accepted/rejected/sweep need an existing row', () => {
    expect(nextCallState(null, { type: 'accepted', at: t0 })).toBeNull();
    expect(nextCallState(null, { type: 'rejected', at: t0 })).toBeNull();
    expect(nextCallState(null, { type: 'sweep_timeout', at: t0 })).toBeNull();
  });

  it('sweep_timeout closes a ringing call as missed', () => {
    const next = nextCallState(row('ringing'), { type: 'sweep_timeout', at: at(120) });
    expect(next?.patch).toEqual({
      status: 'missed', ended_at: at(120), ended_by: 'sweep', sdp_offer: null, sdp_answer: null, answered_by: null, last_event_at: at(120),
    });
    expect(next?.becameMissed).toBe(true);
  });

  it('v2.0-b: sweep_timeout leaves a ringing row with a dispatched accept until the cap, then closes it as unknown', () => {
    const dispatched = row('ringing', { accept_dispatched: true, started_at: t0 });
    expect(nextCallState(dispatched, { type: 'sweep_timeout', at: at(RING_TIMEOUT_SECONDS + 30) })).toBeNull();
    expect(nextCallState(dispatched, { type: 'sweep_timeout', at: at(ACCEPTED_CAP_SECONDS - 1) })).toBeNull();
    const late = at(ACCEPTED_CAP_SECONDS);
    expect(nextCallState(dispatched, { type: 'sweep_timeout', at: late })).toEqual({
      patch: { status: 'unknown', ended_at: late, ended_by: 'sweep', sdp_offer: null, sdp_answer: null, last_event_at: late },
      becameRinging: false, becameMissed: false,
    });
    // Without a start time the dispatched row is never closed by the machine.
    expect(nextCallState(row('ringing', { accept_dispatched: true }), { type: 'sweep_timeout', at: late })).toBeNull();
    // A plain ringing row is still missed after the ring window.
    expect(nextCallState(row('ringing', { started_at: t0 }), { type: 'sweep_timeout', at: at(RING_TIMEOUT_SECONDS) })?.patch.status).toBe('missed');
  });

  it('v2.0-b: without a dispatched accept a start time and a duration do not make a ringing call answered', () => {
    for (const extra of [{}, { accept_dispatched: false }]) {
      const next = nextCallState(row('ringing', extra), terminate(60));
      expect(next?.patch).toMatchObject({ status: 'missed', answered_by: null });
      expect(next?.patch).not.toHaveProperty('accepted_at');
      expect(next?.becameMissed).toBe(true);
    }
  });

  it('v2.0-b: a call closed after a refused hang-up is still settled by its terminate, and by nothing else', () => {
    const closed = { closed_on_hangup: true };
    expect(nextCallState(row('unknown', { ...closed, accepted_at: t0 }), terminate(60))?.patch)
      .toMatchObject({ status: 'completed', duration_seconds: 60, ended_by: 'webhook' });
    expect(nextCallState(row('unknown', closed), terminate(60))?.patch).toMatchObject({ status: 'completed', accepted_at: t0 });
    expect(nextCallState(row('unknown', closed), unanswered(60))).toMatchObject({ patch: { status: 'missed' }, becameMissed: true });
    const others: CallEvent[] = [connect(1), { type: 'accepted', at: at(1) }, { type: 'sweep_timeout', at: at(ACCEPTED_CAP_SECONDS) }];
    for (const event of others) expect(nextCallState(row('unknown', closed), event)).toBeNull();
  });

  it('v2.0-b: replays after the settled terminate still change nothing', () => {
    for (const status of TERMINAL) {
      expect(nextCallState(row(status, { accept_dispatched: true }), terminate(60))).toBeNull();
      expect(nextCallState(row(status, { accept_dispatched: true }), unanswered(60))).toBeNull();
    }
  });

  it('sweep_timeout closes an accepted call as unknown only after the cap, without an alert', () => {
    const accepted = row('accepted', { accepted_at: t0 });
    expect(nextCallState(accepted, { type: 'sweep_timeout', at: at(120) })).toBeNull();
    const late = at(ACCEPTED_CAP_SECONDS);
    expect(nextCallState(accepted, { type: 'sweep_timeout', at: late })).toEqual({
      patch: { status: 'unknown', ended_at: late, ended_by: 'sweep', sdp_offer: null, sdp_answer: null, last_event_at: late },
      becameRinging: false, becameMissed: false,
    });
  });

  it('accepted is never re-applied and never goes back to ringing', () => {
    expect(nextCallState(row('accepted'), { type: 'accepted', at: at(9) })).toBeNull();
    expect(nextCallState(row('accepted'), { type: 'rejected', at: at(9) })).toBeNull();
  });

  it('last_event_at never moves backwards', () => {
    const next = nextCallState(row('ringing', { last_event_at: at(50) }), { type: 'accepted', at: at(10) });
    expect(next?.patch.last_event_at).toEqual(at(50));
  });

  it('every terminal patch clears both SDP columns', () => {
    const terminals = [
      nextCallState(row('ringing'), terminate()), nextCallState(row('accepted'), terminate()),
      nextCallState(row('ringing'), { type: 'rejected', at: t0 }), nextCallState(row('ringing'), { type: 'sweep_timeout', at: t0 }),
      nextCallState(null, terminate()),
    ];
    for (const next of terminals) expect(next?.patch).toMatchObject({ sdp_offer: null, sdp_answer: null });
  });

  it('an out-of-range duration is not stored', () => {
    const next = nextCallState(row('accepted'), { ...(terminate() as Extract<CallEvent, { type: 'terminate' }>), durationSeconds: 999_999 });
    expect(next?.patch.duration_seconds).toBeNull();
  });
});

describe('nextCallState for a call we placed (v2.0-c)', () => {
  const out = (status: CallStatus, extra: Partial<CallStateRow> = {}) => row(status, { direction: 'outbound', started_at: t0, ...extra });
  const answerSdp = (s = 2): CallEvent => ({ type: 'answer_sdp', at: at(s), sdpAnswer: 'v=0 answer' });

  it('stores the SDP answer once while dialing, then goes accepted and completed', () => {
    expect(nextCallState(out('dialing'), answerSdp())).toEqual({
      patch: { status: 'dialing', sdp_answer: 'v=0 answer', last_event_at: at(2) }, becameRinging: false, becameMissed: false,
    });
    expect(nextCallState(out('dialing', { accept_dispatched: true }), answerSdp())).toBeNull();
    expect(nextCallState(out('dialing'), { type: 'answer_sdp', at: at(2), sdpAnswer: null })).toBeNull();
    expect(nextCallState(out('dialing'), { type: 'accepted', at: at(5) })?.patch).toEqual({ status: 'accepted', accepted_at: at(5), last_event_at: at(5) });
    const done = nextCallState(out('accepted', { accepted_at: at(5) }), terminate(40));
    expect(done?.patch).toMatchObject({ status: 'completed', sdp_offer: null, sdp_answer: null });
    expect(done?.patch).not.toHaveProperty('answered_by');
    // The terminate can be the first sign that it was answered.
    expect(nextCallState(out('dialing'), terminate(40))?.patch).toMatchObject({ status: 'completed', accepted_at: at(0) });
    expect(nextCallState(out('accepted', { accepted_at: at(5) }), terminate(40, 'FAILED'))?.patch.status).toBe('failed');
  });

  it('keeps an SDP answer that is delivered after the accepted status, once', () => {
    expect(nextCallState(out('accepted', { accepted_at: at(5) }), answerSdp(6))?.patch)
      .toEqual({ status: 'accepted', sdp_answer: 'v=0 answer', last_event_at: at(6) });
    expect(nextCallState(out('accepted', { accepted_at: at(5), accept_dispatched: true }), answerSdp(7))).toBeNull();
  });

  it('declined is rejected, unanswered is failed, never missed, and the caller is kept', () => {
    const declined = nextCallState(out('dialing'), { type: 'rejected', at: at(4) });
    expect(declined?.patch).toMatchObject({ status: 'rejected', sdp_answer: null, ended_by: 'webhook' });
    expect(declined?.patch).not.toHaveProperty('answered_by');
    const none = nextCallState(out('dialing'), unanswered(30));
    expect(none?.patch).toMatchObject({ status: 'failed', ended_by: 'webhook' });
    expect(none?.patch).not.toHaveProperty('answered_by');
    expect(none?.becameMissed).toBe(false);
  });

  it('the sweep closes a dial as unknown after its limit and an accepted call after the cap', () => {
    const sweep = (s: number): CallEvent => ({ type: 'sweep_timeout', at: at(s) });
    expect(nextCallState(out('dialing'), sweep(DIAL_TIMEOUT_SECONDS - 1))).toBeNull();
    expect(nextCallState(out('dialing'), sweep(DIAL_TIMEOUT_SECONDS))?.patch).toMatchObject({ status: 'unknown', ended_by: 'sweep' });
    expect(nextCallState(out('accepted', { accepted_at: t0 }), sweep(DIAL_TIMEOUT_SECONDS))).toBeNull();
    expect(nextCallState(out('accepted', { accepted_at: t0 }), sweep(ACCEPTED_CAP_SECONDS))?.patch.status).toBe('unknown');
  });

  it('a late terminate settles an unclear dial; other late or replayed events change nothing', () => {
    expect(nextCallState(out('unknown', { closed_on_hangup: true }), terminate(60))?.patch.status).toBe('completed');
    expect(nextCallState(out('unknown', { closed_on_hangup: true }), unanswered(60))?.patch.status).toBe('failed');
    expect(nextCallState(out('unknown', { closed_on_hangup: false }), terminate(60))).toBeNull();
    for (const status of TERMINAL.filter((s) => s !== 'unknown')) {
      for (const event of [answerSdp(), terminate(), { type: 'accepted', at: at(5) } as CallEvent, { type: 'rejected', at: at(5) } as CallEvent]) {
        expect(nextCallState(out(status), event)).toBeNull();
      }
    }
    expect(nextCallState(out('dialing'), connect())).toBeNull();
  });

  it('a webhook never creates an outbound row', () => {
    expect(nextCallState(null, answerSdp())).toBeNull();
  });
});

describe('a call outside calling hours (left-a)', () => {
  it('is missed the moment it came in, without SDP and without ringing', () => {
    expect(outsideHoursTransition(t0)).toEqual({
      patch: {
        status: 'missed', started_at: t0, ended_at: t0, ended_by: 'webhook', sdp_offer: null, sdp_answer: null, answered_by: null, last_event_at: t0,
      },
      becameRinging: false, becameMissed: true,
    });
  });

  it('stays as it is when Meta then reports its end, the decline, or the sweep runs', () => {
    const stored = row(outsideHoursTransition(t0).patch.status);
    for (const event of [unanswered(), terminate(), { type: 'rejected', at: at(3) }, { type: 'sweep_timeout', at: at(200) }] as CallEvent[]) {
      expect(nextCallState(stored, event)).toBeNull();
    }
  });
});
