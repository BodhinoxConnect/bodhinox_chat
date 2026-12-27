import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => { throw new Error('no database in this test'); } }));

import { nextVoiceState, type VoiceCallState } from '@/lib/voice/state';
import {
  DURATION_GAP_SECONDS, fitsCall, INDIA_MEDIA_BLOCK_CODE, providerAnswered, providerEvent, receiptOutcome, rowExpected, runVoiceStatus,
  type MatchCandidate, type ProviderFacts,
} from './provider-status';

const T0 = Date.UTC(2027, 2, 20, 10, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000);
const CALLER = '919812345678';

/** Plivo: rang at 0, answered at 8, ended at 68. */
const facts = (change: Partial<ProviderFacts> = {}): ProviderFacts => ({
  callUuid: '90b6eb07-796c-4d86-a4fd-44ed11667ddb', callerNumber: CALLER, initiatedAt: at(0), answeredAt: at(8), endedAt: at(68),
  durationSeconds: 60, hangupCode: 4000, ...change,
});
const unanswered = (change: Partial<ProviderFacts> = {}) => facts({ answeredAt: null, durationSeconds: 0, endedAt: at(20), ...change });

/** Ours: started at 3, answered at 9, finished by the caller at 69, service silent. */
const ours = (change: Partial<MatchCandidate> = {}): MatchCandidate => ({
  channel: 'pstn', status: 'completed', started_at: at(3), answered_at: at(9), ended_at: at(69), ended_by: 'caller', provider_confirmed_at: null,
  remote_phone: CALLER, has_contact: false, contact_phone: null, posting: false, ...change,
});

describe('providerAnswered', () => {
  it('takes an answer time or a duration above 0 as an answer', () => {
    expect(providerAnswered({ answeredAt: at(8), durationSeconds: null })).toBe(true);
    expect(providerAnswered({ answeredAt: null, durationSeconds: 1 })).toBe(true);
    expect(providerAnswered({ answeredAt: null, durationSeconds: 0 })).toBe(false);
    expect(providerAnswered({ answeredAt: null, durationSeconds: null })).toBe(false);
  });
});

describe('providerEvent', () => {
  it('turns an answered call into ended by the provider, with Plivo\'s answer time and duration', () => {
    expect(providerEvent(facts())).toEqual({
      event: { type: 'ended', at: at(68), by: 'provider', reason: 'provider_ended', answeredAt: at(8), durationSeconds: 60, source: 'provider' },
      code: 'plivo_4000',
    });
  });

  it('turns a call nobody answered into not_answered', () => {
    expect(providerEvent(unanswered({ hangupCode: 3010 }))).toEqual({
      event: { type: 'not_answered', at: at(20), code: 'provider_not_answered', source: 'provider' }, code: 'plivo_3010',
    });
  });

  it('turns code 4590 into failed with media_left_india, answered or not', () => {
    expect(INDIA_MEDIA_BLOCK_CODE).toBe(4590);
    for (const f of [facts({ hangupCode: 4590 }), unanswered({ hangupCode: 4590 })])
      expect(providerEvent(f)).toEqual({ event: { type: 'failed', at: f.endedAt, code: 'media_left_india', source: 'provider' }, code: 'plivo_4590' });
  });

  it('keeps the event\'s own word when Plivo gave no code', () => {
    expect(providerEvent(facts({ hangupCode: null })).code).toBeUndefined();
  });

  it('gives codes the event row and the call row accept', () => {
    for (const f of [facts(), unanswered(), facts({ hangupCode: 4590 }), facts({ hangupCode: 99_999 }), facts({ hangupCode: 0 })]) {
      const { event, code } = providerEvent(f);
      if (code !== undefined) expect(code).toMatch(/^[a-z0-9_]{1,60}$/);
      const word = event.type === 'ended' ? event.reason : 'code' in event ? event.code : null;
      expect(word).toMatch(/^[a-z_]{1,40}$/);
    }
  });
});

describe('what Plivo\'s event does to a call (ca1-a state machine)', () => {
  const state = (change: Partial<VoiceCallState> = {}): VoiceCallState => ({
    status: 'in_progress', direction: 'inbound', max_call_seconds: 300, started_at: at(3), answered_at: at(9), ended_at: null, last_event_at: at(9),
    duration_seconds: null, ended_by: null, end_reason: null, ...change,
  });
  const apply = (call: VoiceCallState, f: ProviderFacts) => nextVoiceState(call, providerEvent(f).event, at(600));

  it('never changes a final state: a repeated, late or contradicting report changes nothing', () => {
    for (const status of ['completed', 'missed', 'failed'] as const)
      for (const f of [facts(), unanswered(), facts({ hangupCode: 4590 })])
        expect(apply(state({ status, ended_at: at(69), answered_at: status === 'completed' ? at(9) : null }), f)).toBeNull();
  });

  it('completes a call whose finish never came, without writing Plivo\'s length into our own duration', () => {
    const t = apply(state(), facts());
    expect(t?.patch).toMatchObject({ status: 'completed', ended_at: at(68), ended_by: 'provider', end_reason: 'provider_ended', duration_seconds: null });
    expect(t?.becameFinal).toBe(true);
  });

  it('settles a swept call', () => {
    const swept = state({ status: 'unknown', ended_at: at(400), ended_by: 'sweep', end_reason: 'no_word' });
    expect(apply(swept, facts())).toMatchObject({ settled: true, patch: { status: 'completed', ended_by: 'provider' } });
    const sweptRinging = state({ status: 'unknown', answered_at: null, ended_at: at(100), ended_by: 'sweep', end_reason: 'no_word' });
    expect(apply(sweptRinging, unanswered())).toMatchObject({ settled: true, becameMissed: true, patch: { status: 'missed', end_reason: 'provider_not_answered' } });
  });

  it('keeps the answer when Plivo says nobody answered a call that is in progress', () => {
    expect(apply(state(), unanswered())).toBeNull();
  });

  it('fails a call Plivo blocked for leaving India', () => {
    expect(apply(state({ status: 'ringing', answered_at: null }), unanswered({ hangupCode: 4590 }))?.patch).toMatchObject({
      status: 'failed', end_reason: 'media_left_india', ended_by: 'provider',
    });
  });

  it('never reopens a call', () => {
    for (const f of [facts(), unanswered(), facts({ hangupCode: 4590 })])
      expect(apply(state({ status: 'unknown', ended_at: at(400), ended_by: 'sweep' }), f)?.reopened ?? false).toBe(false);
  });
});

describe('a call we made (ca3-c)', () => {
  it('counts an answer more than the block of its sound', () => {
    expect(providerEvent(facts({ hangupCode: INDIA_MEDIA_BLOCK_CODE }), true)).toMatchObject({ event: { type: 'ended' }, code: 'plivo_4590' });
    expect(providerEvent(unanswered({ hangupCode: INDIA_MEDIA_BLOCK_CODE }), true).event.type).toBe('failed');
  });
  it('shows it when our service said busy and Plivo says answered', () => {
    const busy = { status: 'failed', answered_at: null, duration_seconds: null };
    expect(receiptOutcome(facts(), { ...busy, direction: 'outbound' })).toBe('disagrees');
    expect(receiptOutcome(facts(), { ...busy, direction: 'inbound' })).toBe('matched');
    expect(receiptOutcome(unanswered(), { ...busy, direction: 'outbound' })).toBe('matched');
  });
});

describe('receiptOutcome', () => {
  const call = (change: object = {}) => ({ status: 'completed', answered_at: at(9), duration_seconds: 60, ...change });

  it('is matched when both agree', () => {
    expect(receiptOutcome(facts(), call())).toBe('matched');
    expect(receiptOutcome(unanswered(), call({ status: 'missed', answered_at: null, duration_seconds: null }))).toBe('matched');
  });

  it('disagrees when Plivo says answered and we say missed', () => {
    expect(receiptOutcome(facts(), call({ status: 'missed', answered_at: null, duration_seconds: null }))).toBe('disagrees');
  });

  it('is matched for a refused call whose caller was forwarded, or heard a message of at most 60 s; a longer one was answered elsewhere (ca3-b)', () => {
    const of = (fallback: string | null, f: ProviderFacts) => receiptOutcome(f, call({ status: 'missed', answered_at: null, duration_seconds: null, fallback }));
    for (const fallback of ['message', 'forward', null]) expect(of(fallback, unanswered())).toBe('matched');
    for (const seconds of [1, 60, 61, 900]) {
      expect(of('message', facts({ durationSeconds: seconds }))).toBe(seconds <= 60 ? 'matched' : 'disagrees');
      // Also a forward that failed after which the message was spoken: we never learn which it was.
      expect(of('forward', facts({ durationSeconds: seconds }))).toBe('matched');
      expect(of(null, facts({ durationSeconds: seconds }))).toBe('disagrees');
    }
    // Without a duration, from the answer to the end.
    expect(of('message', facts({ durationSeconds: null }))).toBe('matched');
    expect(of('message', facts({ durationSeconds: null, endedAt: at(69) }))).toBe('disagrees');
  });

  it('disagrees when Plivo says unanswered and we have an answer time', () => {
    expect(receiptOutcome(unanswered(), call())).toBe('disagrees');
    expect(receiptOutcome(unanswered(), call({ status: 'in_progress', duration_seconds: null }))).toBe('disagrees');
  });

  it('is a duration gap only above 5 seconds, either way', () => {
    expect(DURATION_GAP_SECONDS).toBe(5);
    expect(receiptOutcome(facts({ durationSeconds: 65 }), call())).toBe('matched');
    expect(receiptOutcome(facts({ durationSeconds: 66 }), call())).toBe('duration_gap');
    expect(receiptOutcome(facts({ durationSeconds: 55 }), call())).toBe('matched');
    expect(receiptOutcome(facts({ durationSeconds: 54 }), call())).toBe('duration_gap');
  });

  it('is matched when one side has no duration to compare', () => {
    expect(receiptOutcome(facts({ durationSeconds: null }), call())).toBe('matched');
    expect(receiptOutcome(facts(), call({ duration_seconds: null }))).toBe('matched');
  });

  it('is matched for a call Plivo ended that we stored as failed or unknown', () => {
    expect(receiptOutcome(facts(), call({ status: 'failed', answered_at: null, duration_seconds: null }))).toBe('matched');
    expect(receiptOutcome(unanswered(), call({ status: 'unknown', answered_at: null, duration_seconds: null }))).toBe('matched');
  });
});

describe('rowExpected', () => {
  it('always expects a row for a call Plivo says was answered', () => {
    for (const status of ['active', 'paused', 'removed'])
      for (const on of [true, false]) expect(rowExpected(facts(), status, on)).toBe(true);
  });

  it('expects a row for an unanswered call only on an active line, with voice on, after 15 seconds of waiting', () => {
    expect(rowExpected(unanswered({ endedAt: at(15) }), 'active', true)).toBe(true);
    expect(rowExpected(unanswered({ endedAt: at(14) }), 'active', true)).toBe(false);
    expect(rowExpected(unanswered({ endedAt: at(5) }), 'active', true)).toBe(false);
    expect(rowExpected(unanswered({ endedAt: at(40) }), 'active', false)).toBe(false);
    expect(rowExpected(unanswered({ endedAt: at(40) }), 'paused', true)).toBe(false);
    expect(rowExpected(unanswered({ endedAt: at(40) }), 'removed', true)).toBe(false);
  });
});

describe('fitsCall (rule c)', () => {
  it('fits a call of the same caller that started near Plivo\'s start and ended near its end', () => {
    expect(fitsCall(facts(), ours())).toBe('fits');
  });

  it('1: never a browser test or a WhatsApp call, and never a call that is already confirmed', () => {
    expect(fitsCall(facts(), ours({ channel: 'web_test' }))).toBe('no');
    expect(fitsCall(facts(), ours({ channel: 'whatsapp' }))).toBe('no');
    expect(fitsCall(facts(), ours({ provider_confirmed_at: at(70) }))).toBe('no');
  });

  it('2: our start is between 10 s before and 60 s after Plivo\'s', () => {
    const live = { status: 'unknown', ended_by: 'sweep', answered_at: null, ended_at: at(200) };
    expect(fitsCall(facts(), ours({ ...live, started_at: at(-10) }))).toBe('fits');
    expect(fitsCall(facts(), ours({ ...live, started_at: at(-11) }))).toBe('no');
    expect(fitsCall(facts(), ours({ ...live, started_at: at(60) }))).toBe('fits');
    expect(fitsCall(facts(), ours({ ...live, started_at: at(61) }))).toBe('no');
  });

  it('3: the same caller, as the unlinked number or the linked contact\'s, in any spelling of the trunk zero', () => {
    expect(fitsCall(facts(), ours({ remote_phone: '919812345679' }))).toBe('no');
    expect(fitsCall(facts(), ours({ remote_phone: null, has_contact: true, contact_phone: CALLER }))).toBe('fits');
    expect(fitsCall(facts(), ours({ remote_phone: null, has_contact: true, contact_phone: '9109812345678' }))).toBe('fits');
    expect(fitsCall(facts({ callerNumber: '9109812345678' }), ours())).toBe('fits');
    expect(fitsCall(facts(), ours({ remote_phone: null, has_contact: true, contact_phone: '919000000000' }))).toBe('no');
    // The contact lost its number since: nothing to compare.
    expect(fitsCall(facts(), ours({ remote_phone: null, has_contact: true, contact_phone: null }))).toBe('no');
  });

  it('3: short numbers match only exactly', () => {
    expect(fitsCall(facts({ callerNumber: '12345' }), ours({ remote_phone: '12345' }))).toBe('fits');
    expect(fitsCall(facts({ callerNumber: '12345' }), ours({ remote_phone: '102345' }))).toBe('no');
  });

  it('3: a number hidden on one side only is no match', () => {
    expect(fitsCall(facts({ callerNumber: null }), ours())).toBe('no');
    expect(fitsCall(facts(), ours({ remote_phone: null }))).toBe('no');
  });

  it('3: two hidden numbers match only when the two ends were really compared', () => {
    const hidden = facts({ callerNumber: null });
    expect(fitsCall(hidden, ours({ remote_phone: null }))).toBe('fits');
    expect(fitsCall(hidden, ours({ remote_phone: null, ended_at: at(100) }))).toBe('no');
    // Not proven: swept, unknown, never answered, or still live.
    expect(fitsCall(hidden, ours({ remote_phone: null, status: 'unknown', ended_by: 'sweep', ended_at: at(400) }))).toBe('no');
    expect(fitsCall(unanswered({ callerNumber: null }), ours({ remote_phone: null, status: 'missed', answered_at: null, ended_at: at(20), ended_by: 'service' }))).toBe('no');
    expect(fitsCall(hidden, ours({ remote_phone: null, status: 'in_progress', ended_at: null, ended_by: null }))).toBe('no');
  });

  it('4: the record of a missed call does not end the caller\'s quick redial', () => {
    // Plivo: first call rang from 0 to 20 and nobody answered. Ours: the redial, started at 25 and still ringing or answered.
    const first = unanswered();
    expect(fitsCall(first, ours({ status: 'ringing', started_at: at(25), answered_at: null, ended_at: null, ended_by: null }))).toBe('no');
    expect(fitsCall(first, ours({ status: 'in_progress', started_at: at(25), answered_at: at(30), ended_at: null, ended_by: null, posting: true }))).toBe('no');
    expect(fitsCall(first, ours({ status: 'completed', started_at: at(25), answered_at: at(30), ended_at: at(90) }))).toBe('no');
  });

  it('4: allows two seconds between the clocks, measured from our answer when there is one', () => {
    const swept = { status: 'unknown', ended_by: 'sweep', ended_at: at(500) };
    expect(fitsCall(facts({ endedAt: at(20) }), ours({ ...swept, answered_at: at(22) }))).toBe('fits');
    expect(fitsCall(facts({ endedAt: at(20) }), ours({ ...swept, answered_at: at(23) }))).toBe('no');
    expect(fitsCall(unanswered({ endedAt: at(2) }), ours({ ...swept, started_at: at(4), answered_at: null }))).toBe('fits');
    expect(fitsCall(unanswered({ endedAt: at(2) }), ours({ ...swept, started_at: at(5), answered_at: null }))).toBe('no');
  });

  it('5: waits while our service still posts for a live call, and fits once it stopped', () => {
    const live = { status: 'in_progress', ended_at: null, ended_by: null };
    expect(fitsCall(facts(), ours({ ...live, posting: true }))).toBe('wait');
    expect(fitsCall(facts(), ours({ ...live, posting: false }))).toBe('fits');
    expect(fitsCall(unanswered(), ours({ status: 'ringing', answered_at: null, ended_at: null, ended_by: null, posting: true }))).toBe('wait');
    // A slot left on a call that is over does not hold the match back.
    expect(fitsCall(facts(), ours({ posting: true }))).toBe('fits');
  });

  it('5: a call that cannot be this one is refused, not waited for', () => {
    expect(fitsCall(facts(), ours({ status: 'in_progress', ended_at: null, ended_by: null, posting: true, remote_phone: '919000000000' }))).toBe('no');
  });

  it('6: two proven ends are at most 15 s apart', () => {
    expect(fitsCall(facts(), ours({ ended_at: at(83) }))).toBe('fits');
    expect(fitsCall(facts(), ours({ ended_at: at(84) }))).toBe('no');
    expect(fitsCall(facts(), ours({ ended_at: at(53) }))).toBe('fits');
    expect(fitsCall(facts(), ours({ ended_at: at(52) }))).toBe('no');
  });

  it('6: does not compare an end the sweep wrote', () => {
    expect(fitsCall(facts(), ours({ status: 'unknown', ended_by: 'sweep', ended_at: at(700) }))).toBe('fits');
    expect(fitsCall(unanswered(), ours({ status: 'unknown', ended_by: 'sweep', answered_at: null, ended_at: at(95) }))).toBe('fits');
  });

  it('6: does not compare the end of a call that was never answered: a refused call ends for Plivo perhaps 20 s later', () => {
    const refused = ours({ status: 'missed', answered_at: null, ended_at: at(3), ended_by: 'service' });
    expect(fitsCall(unanswered({ endedAt: at(23) }), refused)).toBe('fits');
  });
});

describe('runVoiceStatus', () => {
  it.each([
    [{}], [{ receiptId: 'x', look: 0 }], [{ receiptId: '11111111-1111-4111-8111-111111111111' }],
    [{ receiptId: '11111111-1111-4111-8111-111111111111', look: 5 }], [{ receiptId: '11111111-1111-4111-8111-111111111111', look: -1 }],
    [{ receiptId: '11111111-1111-4111-8111-111111111111', look: 1.5 }], [{ receiptId: "1' OR '1'='1", look: 0 }],
  ])('refuses the payload %j before it touches the database', async (payload) => {
    await expect(runVoiceStatus(payload)).rejects.toThrow('Invalid voice.status payload');
  });
});
