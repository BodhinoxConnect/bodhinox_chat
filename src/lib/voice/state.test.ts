import { describe, expect, it } from 'vitest';
import {
  nextVoiceState, type EndedBy, type VoiceCallState, type VoiceEvent, type VoiceStatus, type VoiceTransition,
} from './state';

const T0 = Date.UTC(2027, 2, 15, 6, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000);
const NOW = at(100_000);

const base: VoiceCallState = {
  status: 'ringing', direction: 'inbound', max_call_seconds: 300, started_at: at(0), answered_at: null, ended_at: null,
  last_event_at: at(0), duration_seconds: null, ended_by: null, end_reason: null,
};
const swept = { status: 'unknown', ended_at: at(90), ended_by: 'sweep', end_reason: 'no_word', last_event_at: at(90) } as const;
const states = {
  ringing: base,
  dialing: { ...base, status: 'dialing', direction: 'outbound' },
  in_progress: { ...base, status: 'in_progress', answered_at: at(10) },
  completed: { ...base, status: 'completed', answered_at: at(10), ended_at: at(70), duration_seconds: 60, ended_by: 'caller' },
  missed: { ...base, status: 'missed', ended_at: at(20), ended_by: 'caller' },
  failed: { ...base, status: 'failed', ended_at: at(20), ended_by: 'service', end_reason: 'broken' },
  unknown_in: { ...base, ...swept },
  unknown_out: { ...base, ...swept, direction: 'outbound' },
  unknown_answered: { ...base, ...swept, answered_at: at(10) },
} satisfies Record<string, VoiceCallState>;

const ended = (extra: Partial<Extract<VoiceEvent, { type: 'ended' }>> = {}): VoiceEvent =>
  ({ type: 'ended', at: at(700), by: 'caller', reason: 'hangup', answeredAt: null, durationSeconds: null, ...extra });
const events = {
  arrived: { type: 'arrived', at: at(700) },
  dial_started: { type: 'dial_started', at: at(700) },
  answered: { type: 'answered', at: at(700) },
  ended_plain: ended(),
  ended_zero: ended({ durationSeconds: 0 }),
  ended_answer: ended({ answeredAt: at(20) }),
  ended_duration: ended({ durationSeconds: 30 }),
  not_answered: { type: 'not_answered', at: at(700), code: 'busy' },
  failed: { type: 'failed', at: at(700), code: 'broken' },
  sweep: { type: 'sweep_timeout', at: at(700) },
} satisfies Record<string, VoiceEvent>;

/** The row after a transition: every field the machine owns comes from the patch. */
const apply = (current: VoiceCallState | null, t: VoiceTransition): VoiceCallState => ({ ...(current ?? base), ...t.patch });

/** The CHECKs of voice_calls (design 1.5) that the machine's columns can break. */
function brokenChecks(r: VoiceCallState): string[] {
  const live = ['ringing', 'dialing', 'in_progress'].includes(r.status);
  const dates = [r.started_at, r.last_event_at, r.answered_at, r.ended_at].filter((d) => d !== null);
  const checks: Record<string, boolean> = {
    dates: dates.every((d) => Number.isFinite(d.getTime())),
    ended: live === (r.ended_at === null),
    answered: (!['in_progress', 'completed'].includes(r.status) || r.answered_at !== null)
      && (!['ringing', 'dialing', 'missed'].includes(r.status) || r.answered_at === null),
    order: (r.answered_at === null || r.answered_at >= r.started_at)
      && (r.ended_at === null || r.ended_at >= (r.answered_at ?? r.started_at)),
    duration: r.duration_seconds === null
      || (Number.isInteger(r.duration_seconds) && r.duration_seconds >= 0 && r.duration_seconds <= 86_400),
    ended_by: r.ended_by === null
      || ['caller', 'agent', 'limit', 'staff', 'service', 'provider', 'sweep'].includes(r.ended_by),
    end_reason: r.end_reason === null || /^[a-z_]{1,40}$/.test(r.end_reason),
  };
  return Object.keys(checks).filter((name) => !checks[name]);
}

describe('nextVoiceState: table 3.1', () => {
  const columns = ['none', 'ringing', 'dialing', 'in_progress', 'completed', 'missed', 'failed', 'unknown_in', 'unknown_out',
    'unknown_answered'] as const;
  // One status per column; '-' is no change (or refused, without a row).
  const table: Record<keyof typeof events, string> = {
    arrived:        'ringing - - - - - - - - -',
    dial_started:   'dialing - - - - - - - - -',
    answered:       '- in_progress in_progress - - - - in_progress in_progress -',
    ended_plain:    '- missed failed completed - - - missed failed completed',
    ended_zero:     '- missed failed completed - - - missed failed completed',
    ended_answer:   '- completed completed completed - - - completed completed completed',
    ended_duration: '- completed completed completed - - - completed completed completed',
    not_answered:   '- missed failed - - - - missed failed -',
    failed:         '- failed failed failed - - - failed failed failed',
    sweep:          '- unknown unknown unknown - - - - - -',
  };
  for (const [name, cells] of Object.entries(table)) {
    cells.split(' ').forEach((expected, i) => {
      const column = columns[i];
      it(`${name} on ${column}: ${expected}`, () => {
        const current = column === 'none' ? null : states[column];
        const result = nextVoiceState(current, events[name as keyof typeof events], NOW);
        expect(result?.patch.status ?? '-').toBe(expected);
        if (result) expect(brokenChecks(apply(current, result))).toEqual([]);
      });
    });
  }

  it.each([
    ['ringing', states.ringing, 90], ['dialing', states.dialing, 180],
    // max_call_seconds + 300, counted from the answer at 10 s, not from the start
    ['in_progress', states.in_progress, 610],
  ] as const)('sweeps %s only after its own timeout', (_name, current, limit) => {
    expect(nextVoiceState(current, { type: 'sweep_timeout', at: at(limit - 1) }, NOW)).toBeNull();
    expect(nextVoiceState(current, { type: 'sweep_timeout', at: at(limit) }, NOW)?.patch)
      .toMatchObject({ status: 'unknown', ended_at: at(limit), ended_by: 'sweep', end_reason: 'no_word' });
  });

  it('does not sweep early because of a sweep time in the future', () => {
    expect(nextVoiceState(states.ringing, { type: 'sweep_timeout', at: at(5000) }, at(30))).toBeNull();
  });
});

describe('nextVoiceState: side effects 3.2', () => {
  const flags = (t: VoiceTransition | null) =>
    Object.entries(t ?? {}).filter(([, value]) => value === true).map(([key]) => key).sort();
  it.each([
    ['arrived', null, events.arrived, ['becameLive']],
    ['dial started', null, events.dial_started, ['becameLive']],
    ['answered', states.ringing, events.answered, []],
    ['reopened', states.unknown_in, events.answered, ['reopened']],
    ['completed', states.in_progress, events.ended_plain, ['becameFinal']],
    ['missed', states.ringing, events.not_answered, ['becameFinal', 'becameMissed']],
    ['failed', states.dialing, events.not_answered, ['becameFinal']],
    ['unknown', states.ringing, events.sweep, ['becameUnknown']],
    ['settled', states.unknown_answered, events.ended_plain, ['becameFinal', 'settled']],
    ['settled as missed', states.unknown_in, events.not_answered, ['becameFinal', 'becameMissed', 'settled']],
  ])('%s', (_name, current, event, expected) => {
    expect(flags(nextVoiceState(current, event, NOW))).toEqual(expected);
  });

  it('a call refused after the line is known is arrived, then missed by the service with the refusal code', () => {
    const first = apply(null, nextVoiceState(null, { type: 'arrived', at: at(5) }, at(5))!);
    expect(first).toMatchObject({ status: 'ringing', started_at: at(5), last_event_at: at(5) });
    expect(nextVoiceState(first, { type: 'not_answered', at: at(5), code: 'line_paused' }, at(5))?.patch).toMatchObject({
      status: 'missed', ended_at: at(5), ended_by: 'service', end_reason: 'line_paused', answered_at: null, duration_seconds: null,
    });
  });

  it('a late answer reopens a swept call, later than the sweep, with its end fields cleared, and only once', () => {
    const open = apply(states.unknown_in, nextVoiceState(states.unknown_in, { type: 'answered', at: at(95) }, at(200))!);
    expect(open).toMatchObject({
      status: 'in_progress', answered_at: at(95), ended_at: null, duration_seconds: null, ended_by: null, end_reason: null,
    });
    const again = apply(open, nextVoiceState(open, { type: 'sweep_timeout', at: at(1000) }, at(1000))!);
    expect(again).toMatchObject({ status: 'unknown', answered_at: at(95) });
    expect(nextVoiceState(again, { type: 'answered', at: at(95) }, at(1001))).toBeNull();
  });

  it('settling replaces the sweep\'s end fields with the proven ones', () => {
    expect(nextVoiceState(states.unknown_in, ended({ at: at(60), answeredAt: at(10), durationSeconds: 50 }), NOW)?.patch).toEqual({
      status: 'completed', started_at: at(0), answered_at: at(10), ended_at: at(60), last_event_at: at(90),
      duration_seconds: 50, ended_by: 'caller', end_reason: 'hangup',
    });
  });

  it('an answered call that fails keeps its answer time and duration', () => {
    expect(nextVoiceState({ ...states.in_progress, duration_seconds: 12 }, events.failed, NOW)?.patch)
      .toMatchObject({ status: 'failed', answered_at: at(10), duration_seconds: 12, ended_by: 'service', end_reason: 'broken' });
  });

  it('an end before the answer completes the call, and the late answer changes nothing', () => {
    const done = apply(states.ringing, nextVoiceState(states.ringing, events.ended_answer, NOW)!);
    expect(done).toMatchObject({ status: 'completed', answered_at: at(20) });
    expect(nextVoiceState(done, { type: 'answered', at: at(20) }, NOW)).toBeNull();
  });

  it('takes the answer time from the row, then the event, then the end minus the duration', () => {
    const answeredAt = (current: VoiceCallState, event: VoiceEvent) => nextVoiceState(current, event, NOW)?.patch.answered_at;
    expect(answeredAt(states.in_progress, ended({ answeredAt: at(20), durationSeconds: 30 }))).toEqual(at(10));
    expect(answeredAt(states.ringing, ended({ answeredAt: at(20), durationSeconds: 30 }))).toEqual(at(20));
    expect(answeredAt(states.ringing, ended({ durationSeconds: 30 }))).toEqual(at(670));
    expect(answeredAt(states.ringing, ended({ durationSeconds: 5000 }))).toEqual(at(0));
  });
});

describe('nextVoiceState: a call only the provider saw (3.4)', () => {
  it('only a provider event may make a row that starts final', () => {
    expect(nextVoiceState(null, { type: 'not_answered', at: at(5), code: 'busy', source: 'service' }, NOW)).toBeNull();
    const missed = nextVoiceState(null, { type: 'not_answered', at: at(5), code: 'busy', source: 'provider' }, NOW);
    expect(missed).toMatchObject({ becameFinal: true, becameMissed: true, becameLive: false });
    expect(missed?.patch).toMatchObject({ status: 'missed', started_at: at(5), ended_at: at(5), ended_by: 'provider', end_reason: 'busy' });
    for (const event of [ended({ source: 'provider', durationSeconds: 30 }), { ...events.failed, source: 'provider' as const }]) {
      expect(nextVoiceState(null, event, NOW)?.patch)
        .toMatchObject({ status: 'failed', answered_at: null, duration_seconds: null, ended_by: 'provider', end_reason: 'service_never_joined' });
    }
  });
});

describe('nextVoiceState: a provider status on a call we know', () => {
  it.each([['ringing', states.ringing], ['unknown', states.unknown_in]])('says that the provider ended a %s call', (_name, current) => {
    for (const event of [events.not_answered, events.failed]) {
      expect(nextVoiceState(current, { ...event, source: 'provider' }, NOW)?.patch.ended_by).toBe('provider');
      expect(nextVoiceState(current, event, NOW)?.patch.ended_by).toBe('service');
    }
  });

  it('uses the provider\'s length as proof of an answer, but never stores it as the length we measured', () => {
    const event = ended({ by: 'provider', source: 'provider', durationSeconds: 75 });
    for (const current of [states.unknown_answered, states.unknown_in]) {
      expect(nextVoiceState(current, event, NOW)?.patch).toMatchObject({ status: 'completed', ended_by: 'provider', duration_seconds: null });
    }
    expect(nextVoiceState(states.unknown_in, event, NOW)?.patch.answered_at).toEqual(at(625));
  });
});

describe('nextVoiceState: wrong clocks and values', () => {
  it('turns a future time into now, then raises a time before the previous step', () => {
    expect(nextVoiceState(states.ringing, { type: 'answered', at: at(500) }, at(30))?.patch.answered_at).toEqual(at(30));
    expect(nextVoiceState(states.ringing, { type: 'answered', at: at(-50) }, at(30))?.patch.answered_at).toEqual(at(0));
    expect(nextVoiceState(states.in_progress, ended({ at: at(3) }), at(30))?.patch.ended_at).toEqual(at(10));
  });

  it('never lowers a stored time because the next app server\'s clock is behind', () => {
    const open = apply(states.ringing, nextVoiceState(states.ringing, { type: 'answered', at: at(10) }, at(10))!);
    expect(nextVoiceState(open, ended({ at: at(9), durationSeconds: 1 }), at(8))?.patch)
      .toMatchObject({ started_at: at(0), answered_at: at(10), ended_at: at(10), last_event_at: at(10) });
    const fresh = { ...base, started_at: at(5), last_event_at: at(5) };
    expect(nextVoiceState(fresh, { type: 'answered', at: at(2) }, at(2))?.patch).toMatchObject({ started_at: at(5), answered_at: at(5) });
  });

  it('an invalid answer time is no proof of an answer', () => {
    expect(nextVoiceState(states.ringing, ended({ at: at(70), answeredAt: new Date(Number.NaN) }), at(1000))?.patch)
      .toMatchObject({ status: 'missed', answered_at: null, ended_at: at(70) });
  });

  it('keeps a length with a fraction as whole seconds and as proof of an answer', () => {
    for (const [durationSeconds, stored] of [[60.4, 60], [1.5, 2], [0.2, 1]]) {
      expect(nextVoiceState(states.ringing, ended({ durationSeconds }), NOW)?.patch).toMatchObject({ status: 'completed', duration_seconds: stored });
    }
  });

  it('stores no length longer than the call could last: its own limit plus the sweep\'s grace', () => {
    expect(nextVoiceState(states.in_progress, ended({ at: at(70), durationSeconds: 86_400 }), NOW)?.patch.duration_seconds).toBe(600);
    expect(nextVoiceState(states.in_progress, ended({ durationSeconds: 310 }), NOW)?.patch.duration_seconds).toBe(310);
  });

  it('drops a reason or duration the database would refuse, and an impossible duration is no proof of an answer', () => {
    expect(nextVoiceState(states.ringing, { type: 'failed', at: at(5), code: 'sip_486' }, NOW)?.patch.end_reason).toBeNull();
    for (const durationSeconds of [-1, -0.4, 86_401, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(nextVoiceState(states.ringing, ended({ durationSeconds }), NOW)?.patch)
        .toMatchObject({ status: 'missed', duration_seconds: null });
    }
  });
});

describe('nextVoiceState: any order of events', () => {
  it('always satisfies the database CHECKs and never goes back to ringing or dialing', () => {
    let seed = 20271223;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];
    const allowed: Partial<Record<VoiceStatus, readonly VoiceStatus[]>> = {
      ringing: ['in_progress', 'completed', 'missed', 'failed', 'unknown'],
      dialing: ['in_progress', 'completed', 'failed', 'unknown'],
      in_progress: ['completed', 'failed', 'unknown'],
      unknown: ['in_progress', 'completed', 'missed', 'failed'],
    };
    const seen = new Set<string>();
    for (let run = 0; run < 5_000; run++) {
      const direction = pick(['inbound', 'outbound'] as const);
      let clock = 0;
      let call: VoiceCallState | null = null;
      let reopened = 0;
      const trail: string[] = [];
      for (let step = 0; step < 10; step++) {
        clock += pick([0, 1, 20, 95, 200, 700]);
        const time = () => (random() < 0.02 ? new Date(Number.NaN) : at(clock + pick([0, 0, 0, -1, -30, -400, 60, 5000])));
        const code = pick(['busy', 'no_answer', 'sip_486', 'Bad Code', '', 'x'.repeat(41)]);
        const source = pick([undefined, 'service', 'provider'] as const);
        const type: VoiceEvent['type'] = step === 0 && random() < 0.8 ? (direction === 'inbound' ? 'arrived' : 'dial_started')
          : pick([direction === 'inbound' ? 'arrived' : 'dial_started', 'answered', 'ended', 'not_answered', 'failed', 'sweep_timeout', 'sweep_timeout']);
        const event: VoiceEvent = type === 'ended'
          ? { type, at: time(), by: pick<EndedBy>(['caller', 'agent', 'limit', 'staff', 'service', 'provider']), reason: pick([null, code]),
            answeredAt: random() < 0.4 ? time() : null, durationSeconds: pick([null, 0, 1, 30, 900, 86_400, 86_401, -5, 2.5]), source }
          : type === 'not_answered' || type === 'failed' ? { type, at: time(), code, source }
            : { type, at: time() };
        // The clocks of two app servers differ a little.
        const now = at(clock + pick([0, 0, 3, -3]));
        const result = nextVoiceState(call, event, now);
        if (!result) continue;
        const next = apply(call ?? { ...base, direction }, result);
        if (call) expect(next.started_at >= call.started_at && next.last_event_at >= call.last_event_at, trail.join(' ')).toBe(true);
        trail.push(`${call?.status ?? 'none'}>${next.status}`);
        expect(brokenChecks(next), trail.join(' ')).toEqual([]);
        if (call) expect(allowed[call.status] ?? [], trail.join(' ')).toContain(next.status);
        // The same event again changes nothing.
        expect(nextVoiceState(next, event, now), trail.join(' ')).toBeNull();
        if (result.reopened) reopened += 1;
        seen.add(trail[trail.length - 1]);
        call = next;
      }
      expect(reopened).toBeLessThanOrEqual(1);
    }
    // The generator really reaches every allowed change.
    for (const [from, targets] of Object.entries(allowed)) for (const to of targets) expect(seen).toContain(`${from}>${to}`);
  });
});
