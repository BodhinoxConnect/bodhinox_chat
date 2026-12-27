// The parts of the voice service's reports that need no database: the strict bodies, the repaired times, the gaps, and
// what is decided from the stored rows. The SQL and the stored results are tested in internal-api.integration.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  call: {} as Record<string, unknown>, events: [] as string[], eventCount: 0, turns: [] as number[],
  writes: [] as { sql: string; values: unknown[] }[], logged: [] as string[], checked: vi.fn(), ended: vi.fn(), renewed: vi.fn(),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_context: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO voice_call_turns')) {
        const fresh = (JSON.parse(values[2] as string) as { seq: number }[]).map((t) => t.seq).filter((seq) => !h.turns.includes(seq));
        h.turns.push(...fresh);
        return fresh.map((seq) => ({ seq }));
      }
      if (sql.includes('SELECT event_key')) return (values[2] as string[]).filter((key) => h.events.includes(key)).map((event_key) => ({ event_key }));
      if (sql.includes('SELECT seq')) return [...h.turns].sort((a, b) => a - b).map((seq) => ({ seq }));
      if (sql.includes('FROM voice_call_requests')) return [];
      return [{ n: sql.includes('voice_call_events') ? h.eventCount : 0 }];
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO voice_call_events') && sql.includes('ON CONFLICT')) {
        if (h.events.includes(values[2] as string)) return 0;
        h.events.push(values[2] as string);
      }
      h.writes.push({ sql, values });
      return 1;
    },
  }),
}));
vi.mock('./call-tokens', () => ({ endCallTokens: h.ended, renewSlot: h.renewed, TOKEN_GRACE_SECONDS: 300 }));
vi.mock('./internal-http', () => ({
  logVoice: ({ code }: { code: string }) => { h.logged.push(code); },
  VoiceRefusal: class extends Error { constructor(readonly status: number, readonly code: string) { super(code); } },
}));
vi.mock('./recording-upload', () => ({
  lockOrRefuse: async () => ({ call: h.call, token: { issue_no: 1 } }),
  checkUpload: h.checked, settleRecording: async (_tx: unknown, _account: string, _call: string, check: unknown) => (check ? 'ready' : 'pending'),
}));

import { finishCall, finishSchema, metricsSchema, missingRanges, storeTurns, turnsSchema, withinCall, type FinishBody, type TurnsBody } from './ingest';

const turn = { seq: 0, speaker: 'caller', content: 'hello', started_ms: 0, ended_ms: 900, language: 'te-IN', interrupted: false };
const event = { key: 'answered', kind: 'answered', code: null, value_ms: null, at_ms: 1_767_225_600_000 };
const turns = (change: object) => turnsSchema.safeParse({ turns: [{ ...turn, ...change }], events: [] }).success;

describe('turns body', () => {
  it('takes a turn, an event or both, and refuses an empty batch, a repeated number and more than 50', () => {
    const ok = (body: object) => turnsSchema.safeParse(body).success;
    expect(ok({ turns: [turn], events: [event] })).toBe(true);
    expect(ok({ turns: [], events: [event] })).toBe(true);
    expect(ok({ turns: [], events: [] })).toBe(false);
    expect(ok({ turns: [turn, { ...turn, content: 'other' }], events: [] })).toBe(false);
    const many = (n: number) => Array.from({ length: n }, (_, seq) => ({ ...turn, seq }));
    expect(ok({ turns: many(50), events: [] })).toBe(true);
    expect(ok({ turns: many(51), events: [] })).toBe(false);
  });
  it('counts 2,000 characters as the database does, and refuses text that cannot be stored', () => {
    expect(turns({ content: 'అ'.repeat(2_000) })).toBe(true);
    expect(turns({ content: '\u{1F600}'.repeat(2_000) })).toBe(true);
    for (const content of ['', 'x'.repeat(2_001), '\u{1F600}'.repeat(2_001), 'a\0b', 'a\ud800b']) expect(turns({ content })).toBe(false);
  });
  it('refuses a number, time, speaker or language outside its range', () => {
    expect(turns({ seq: 1_999, started_ms: null, ended_ms: null, language: null })).toBe(true);
    for (const change of [{ seq: -1 }, { seq: 2_000 }, { seq: 1.5 }, { started_ms: 5, ended_ms: 4 }, { ended_ms: 1_200_001 }, { speaker: 'staff' },
      { language: 'telugu' }]) expect(turns(change)).toBe(false);
  });
  it('refuses any field that names a call or a workspace, at every level, and a free-text field on an event', () => {
    for (const extra of ['call_id', 'account_id', 'text']) {
      expect(turnsSchema.safeParse({ turns: [turn], events: [], [extra]: 'x' }).success).toBe(false);
      expect(turns({ [extra]: 'x' })).toBe(false);
      expect(turnsSchema.safeParse({ turns: [], events: [{ ...event, [extra]: 'x' }] }).success).toBe(false);
    }
    expect(turnsSchema.safeParse({ turns: [], events: [{ ...event, kind: 'something_new' }] }).success).toBe(false);
  });
  it('takes a wish for no more calls only with the way it came', () => {
    const ok = (code: unknown) => turnsSchema.safeParse({ turns: [], events: [{ ...event, key: 'opt_out:1', kind: 'opt_out', code }] }).success;
    expect(['voice', 'key', null, 'staff', 'complaint', ''].filter(ok)).toEqual(['voice', 'key']);
  });
});

it('takes the example bodies of the shared vectors, which the voice service builds too', () => {
  const { signing } = JSON.parse(readFileSync(join(process.cwd(), 'docs/voice-internal/test-vectors.json'), 'utf8')) as { signing: { name: string; path: string; body: string }[] };
  const bodies = (route: string) => signing.filter((c) => c.path.endsWith(`/${route}`) && c.name !== 'the worked example' && !c.name.includes('rotation')).map((c) => JSON.parse(c.body));
  const [turnBodies, finishBodies] = [bodies('turns'), bodies('finish')];
  expect([turnBodies.length, finishBodies.length]).toEqual([2, 1]);
  for (const body of turnBodies) expect(turnsSchema.safeParse(body).error).toBeUndefined();
  for (const body of finishBodies) expect(finishSchema.safeParse(body).error).toBeUndefined();
});

describe('metrics and finish bodies', () => {
  const metrics = { caller_turns: 1, agent_turns: 2, interruptions: 0, first_reply_ms: null, reply_p50_ms: 700, reply_p95_ms: null, stop_p90_ms: null,
    stt_seconds: null, tts_characters: null, llm_input_tokens: 10, llm_output_tokens: null };
  const finish = { outcome: 'ended', ended_by: 'caller', reason: 'caller_hung_up', answered_at_ms: null, ended_at_ms: 1, duration_seconds: 0, last_seq: -1, recording: 'none' };
  it('metrics are numbers only', () => {
    expect(metricsSchema.safeParse(metrics).success).toBe(true);
    for (const change of [{ caller_turns: '1' }, { reply_p50_ms: 'slow' }, { caller_turns: -1 }, { agent_turns: 10_001 }, { stt_seconds: 10_000_001 }, { note: 'x' }])
      expect(metricsSchema.safeParse({ ...metrics, ...change }).success).toBe(false);
  });
  it('finish takes only known outcomes and no call or workspace', () => {
    expect(finishSchema.safeParse(finish).success).toBe(true);
    for (const engine of ['sarvam_livekit', 'x'.repeat(40)]) expect(finishSchema.safeParse({ ...finish, engine }).success).toBe(true);
    for (const change of [{ engine: '' }, { engine: 'Sarvam' }, { engine: 'x'.repeat(41) }, { engine: null }, { language: 'te-IN' }, { outcome: 'completed' }, { ended_by: 'provider' }, { reason: 'free text' }, { duration_seconds: 1_201 }, { last_seq: 2_000 },
      { last_seq: -2 }, { recording: 'ready' }, { call_id: 'x' }, { account_id: 'x' }]) expect(finishSchema.safeParse({ ...finish, ...change }).success).toBe(false);
  });
});

const ref = { accountId: 'acc', tokenId: 'tok', hash: 'h' };
beforeEach(() => {
  const at = new Date(Date.now() - 60_000);
  Object.assign(h, { events: [], eventCount: 0, turns: [], writes: [], logged: [], call: {
    id: 'call', account_id: 'acc', direction: 'inbound', max_call_seconds: 300, status: 'ringing', created_at: at, started_at: at, answered_at: null,
    ended_at: null, last_event_at: at, duration_seconds: null, ended_by: null, end_reason: null,
  } });
  h.checked.mockResolvedValue(null);
});

describe('storeTurns at the limits', () => {
  const post = (turnList: object[], events: object[] = []) => storeTurns(ref, { turns: turnList, events } as TurnsBody);
  const now = () => ({ ...event, at_ms: Date.now() });

  it('a repeat of the batch that filled the last turn is a repeat, not a limit', async () => {
    h.turns = Array.from({ length: 2_000 }, (_, seq) => seq);
    expect(await post([{ ...turn, seq: 1_999 }])).toEqual({ stored: 0, duplicates: 1 });
  });
  it('a full event list never costs the turns beside it, also when the post is repeated', async () => {
    h.eventCount = 500;
    expect(await post([turn], [now()])).toEqual({ stored: 1, duplicates: 1 });
    expect(await post([turn], [now()])).toEqual({ stored: 0, duplicates: 2 });
    expect(h.renewed).toHaveBeenCalledTimes(2);
    expect(h.logged).toEqual(['event_limit', 'event_limit']);
    expect(h.writes).toEqual([]);
  });
  it('stores the events that still fit, never one more', async () => {
    h.eventCount = 499;
    expect(await post([], [now(), { ...event, key: 'r1', kind: 'ai_retry' }])).toEqual({ stored: 1, duplicates: 1 });
    expect(h.events).toEqual(['svc:1:answered']);
  });
  it('stores a retry and a backup as events that changed no status', async () => {
    expect(await post([], [{ ...event, key: 'r1', kind: 'ai_retry' }, { ...event, key: 'b1', kind: 'backup_used' }])).toEqual({ stored: 2, duplicates: 0 });
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].sql).toMatch(/value_ms, applied, occurred_at\)[\s\S]*e\.value_ms, false, e\.occurred_at/);
  });
  it('answers call_limit when nothing of the post has a place, and not for a repeat of stored events', async () => {
    h.eventCount = 500;
    await expect(post([], [now()])).rejects.toMatchObject({ status: 409, code: 'call_limit' });
    h.events = ['svc:1:answered'];
    expect(await post([], [now()])).toEqual({ stored: 0, duplicates: 1 });
  });
});

describe('the agent is ready for a call we make (ca3-c)', () => {
  const ready = (key = 'ready') => ({ ...event, key, kind: 'ready', at_ms: Date.now() });
  const post = (...events: object[]) => storeTurns(ref, { turns: [], events } as unknown as TurnsBody);
  const jobs = () => h.writes.filter((w) => w.sql.includes('INSERT INTO jobs')).map((w) => w.values);
  beforeEach(() => { Object.assign(h.call, { direction: 'outbound', status: 'dialing' }); });

  it('queues the dial once per call, whatever is repeated', async () => {
    expect(await post(ready())).toEqual({ stored: 1, duplicates: 0 });
    expect(jobs()).toEqual([['voice.dial_place', 'acc', JSON.stringify({ callId: 'call' }), 'voice-dial-place:call']]);
    expect(h.writes.find((w) => w.sql.includes('INSERT INTO jobs'))!.sql).toMatch(/'voice-dial-place', 5\)\s+ON CONFLICT \(dedupe_key\) DO NOTHING/);
    h.events = ['svc:1:ready'];
    expect(await post(ready())).toEqual({ stored: 0, duplicates: 1 });
    expect(jobs()).toHaveLength(1);
    // Another key is another event. The key of the job keeps it one dial.
    await post(ready('again'));
    expect(new Set(jobs().map((values) => values[3]))).toEqual(new Set(['voice-dial-place:call']));
  });
  it.each([['a call in', { direction: 'inbound', status: 'ringing' }], ['a call in, whatever its state', { direction: 'inbound' }],
    ['one already answered', { status: 'in_progress' }],
    ['one that the sweep closed', { status: 'unknown' }], ['one that failed', { status: 'failed' }]])('is only a record for %s', async (_name, change) => {
    Object.assign(h.call, change);
    expect(await post(ready())).toEqual({ stored: 1, duplicates: 0 });
    expect(jobs()).toEqual([]);
  });
  it('dials nothing for another event, when there is no place for this one, or when the same post says "answered"', async () => {
    await post({ ...event, key: 'r1', kind: 'ai_retry' });
    h.eventCount = 500;
    await expect(post(ready())).rejects.toMatchObject({ code: 'call_limit' });
    h.eventCount = 0;
    await post(ready(), { ...event, at_ms: Date.now() });
    expect(jobs()).toEqual([]);
  });
});

describe('the shared vectors of a call we make', () => {
  const vectors = JSON.parse(readFileSync(join(process.cwd(), 'docs/voice-internal/test-vectors.json'), 'utf8')) as {
    outbound_ready: unknown; outbound_finish: { name: string; phone: string; finish: object; stored: { status: string; end_reason: string } }[];
  };
  it('has the body of "ready"', () => { expect(turnsSchema.safeParse(vectors.outbound_ready).error).toBeUndefined(); });
  it.each(vectors.outbound_finish.map((c) => [c.name, c] as const))('%s', async (_name, { phone, finish, stored }) => {
    const answered = phone === 'active' || phone === 'machine', at = new Date(Date.now() - 20_000);
    Object.assign(h.call, { direction: 'outbound', status: answered ? 'in_progress' : 'dialing', answered_at: answered ? at : null });
    const body = finishSchema.parse({ ...finish, answered_at_ms: answered ? at.getTime() : null, ended_at_ms: Date.now(), duration_seconds: answered ? 20 : null, last_seq: -1, recording: 'none' });
    expect((await finishCall(ref, body)).status).toBe(stored.status);
    const [row] = h.writes.filter((w) => w.sql.includes('UPDATE voice_calls SET status'));
    expect(row.values).toContain(stored.end_reason);
    expect(h.ended).toHaveBeenCalledTimes(1);
  });
});

describe('a reason of a call we make that cannot be true (ca3-c)', () => {
  const at = Date.now() - 20_000;
  const say = (outcome: string, reason: string, change: object = {}) => finishCall(ref, finishSchema.parse({ outcome, reason, ended_by: 'service', answered_at_ms: null,
    ended_at_ms: at + 15_000, duration_seconds: null, last_seq: -1, recording: 'none', ...change }));
  const stored = () => h.writes.filter((w) => w.sql.includes('UPDATE voice_calls SET status')).map((w) => w.values);
  const refused = { status: 422, code: 'invalid' };
  const PAIRS = [['not_answered', 'busy'], ['failed', 'dial_failed'], ['failed', 'not_dialled'], ['ended', 'voicemail']];
  beforeEach(() => { Object.assign(h.call, { direction: 'outbound', status: 'dialing' }); h.ended.mockClear(); });

  it('takes each reason with its own outcome only, and only for a call we make', async () => {
    for (const [own, reason] of PAIRS) for (const outcome of ['ended', 'not_answered', 'failed']) {
      Object.assign(h, { events: [], writes: [] });
      if (outcome === own) await expect(say(outcome, reason), reason).resolves.toMatchObject({ status: 'failed' });
      else await expect(say(outcome, reason), `${outcome} ${reason}`).rejects.toMatchObject(refused);
      expect(stored(), `${outcome} ${reason}`).toHaveLength(outcome === own ? 1 : 0);
    }
    Object.assign(h.call, { direction: 'inbound', status: 'ringing' });
    h.ended.mockClear();
    for (const [outcome, reason] of PAIRS) await expect(say(outcome, reason), reason).rejects.toMatchObject(refused);
    expect(h.ended).not.toHaveBeenCalled();
  });
  it('an answered call never ends as "nobody was reached"; an answering machine is an answer', async () => {
    Object.assign(h.call, { answered_at: new Date(at) });
    for (const status of ['in_progress', 'unknown']) for (const [outcome, reason] of PAIRS.slice(0, 3)) {
      Object.assign(h.call, { status });
      h.events = [];
      await expect(say(outcome, reason), `${status} ${reason}`).rejects.toMatchObject(refused);
    }
    expect([stored().length, h.ended.mock.calls.length, h.events.length]).toEqual([0, 0, 0]);
    expect(await say('ended', 'voicemail', { answered_at_ms: at, duration_seconds: 15 })).toMatchObject({ status: 'completed' });
  });
  it.each([['its time', { answered_at_ms: at, duration_seconds: 15 }], ['a length alone', { duration_seconds: 15 }]])(
    'keeps the answer that a refused body proves, by %s', async (_name, change) => {
      for (const [outcome, reason] of [...PAIRS.slice(0, 3), ['ended', 'busy']]) {
        Object.assign(h, { events: [], writes: [] });
        await expect(say(outcome, reason, change), reason).rejects.toMatchObject(refused);
        expect(h.events).toEqual(['svc:finish_answered']);
        expect(stored()).toHaveLength(1);
        expect(stored()[0].slice(0, 4)).toEqual(['in_progress', h.call.started_at, new Date(at), null]);
      }
      expect(h.ended).not.toHaveBeenCalled();
    });
  it('a length of 0 is refused too, and proves nothing', async () => {
    await expect(say('failed', 'dial_failed', { duration_seconds: 0 })).rejects.toMatchObject(refused);
    expect(h.events).toEqual([]);
  });
});

describe('finishCall', () => {
  const end = (change: object = {}) => finishCall(ref, {
    outcome: 'ended', ended_by: 'caller', reason: 'caller_hung_up', answered_at_ms: null, ended_at_ms: Date.now() - 1_000, duration_seconds: 5, last_seq: -1,
    recording: 'none', ...change,
  } as FinishBody);
  const engines = () => h.writes.filter((w) => w.sql.includes('SET engine')).map((w) => w.values[0]);

  it('stores the engine of the first finish only', async () => {
    expect((await end({ engine: 'sarvam_livekit' })).status).toBe('completed');
    await end({ engine: 'other' });
    expect(engines()).toEqual(['sarvam_livekit']);
    expect(h.ended).toHaveBeenCalledTimes(1);
  });
  it('does not take an engine from a later finish, and needs none', async () => {
    await end();
    await end({ engine: 'late' });
    expect(engines()).toEqual([]);
  });
  it('asks storage after "uploaded" and after "failed", because a stored upload can lose its reply', async () => {
    for (const recording of ['none', 'pending']) await end({ recording });
    expect(h.checked).not.toHaveBeenCalled();
    h.checked.mockResolvedValue({ recordingId: 'rec', declared: 5, complete: true });
    for (const recording of ['uploaded', 'failed']) expect((await end({ recording })).recording).toBe('ready');
    expect(h.checked).toHaveBeenCalledTimes(2);
  });
  it('refuses a finish that changes nothing while the call has no result, and accepts it when there is one', async () => {
    const answered = new Date(Date.now() - 30_000), wrong = { outcome: 'not_answered', reason: 'session_refused' };
    for (const status of ['in_progress', 'unknown']) {
      Object.assign(h.call, { status, answered_at: answered });
      h.events = [];
      await expect(end(wrong)).rejects.toMatchObject({ status: 422, code: 'invalid' });
    }
    expect(h.ended).not.toHaveBeenCalled();
    for (const status of ['completed', 'missed', 'failed']) {
      Object.assign(h.call, { status });
      h.events = [];
      expect((await end(wrong)).status).toBe(status);
    }
  });
  it('adds the measured length only to a call that Plivo completed without one', async () => {
    const lengths = () => h.writes.filter((w) => w.sql.includes('SET duration_seconds')).map((w) => w.values[0]);
    Object.assign(h.call, { status: 'completed', answered_at: h.call.started_at, ended_by: 'provider' });
    for (const change of [{ ended_by: 'caller' }, { status: 'missed' }, { duration_seconds: 9 }]) {
      const before = h.call;
      h.call = { ...before, ...change };
      h.events = [];
      await end({ duration_seconds: 45 });
      h.call = before;
    }
    h.events = [];
    await end({ duration_seconds: null });
    h.events = [];
    await end({ outcome: 'failed', reason: 'service_error', duration_seconds: 45 });
    expect(lengths()).toEqual([]);
    h.events = [];
    await end({ duration_seconds: 45 });
    await end({ duration_seconds: 50 });
    expect(lengths()).toEqual([45]);
  });
  it('notes a moved time once', async () => {
    for (let i = 0; i < 2; i++) await end({ ended_at_ms: 1 });
    expect(h.logged).toEqual(['time_adjusted']);
  });
});

describe('withinCall', () => {
  const created = new Date('2026-12-23T10:00:00Z'), now = new Date('2026-12-23T10:05:00Z');
  it('keeps a possible time and moves an impossible one to the nearest limit, however large', () => {
    expect(withinCall(created.getTime() + 5, created, now).getTime()).toBe(created.getTime() + 5);
    expect(withinCall(0, created, now).toISOString()).toBe('2026-12-23T09:59:00.000Z');
    expect(withinCall(Number.MAX_SAFE_INTEGER, created, now).toISOString()).toBe('2026-12-23T10:06:00.000Z');
  });
});

describe('missingRanges', () => {
  it('reports every gap up to the last turn, and none when all are there', () => {
    expect(missingRanges([], -1)).toEqual([]);
    expect(missingRanges([], 0)).toEqual([[0, 0]]);
    expect(missingRanges([0, 1, 2], 2)).toEqual([]);
    expect(missingRanges([1, 2, 5], 8)).toEqual([[0, 0], [3, 4], [6, 8]]);
    expect(missingRanges([0, 1, 7], 3)).toEqual([[2, 3]]);
  });
  it('stops at 50 ranges, the first ones', () => {
    const ranges = missingRanges(Array.from({ length: 1_000 }, (_, i) => i * 2 + 1), 1_999);
    expect(ranges).toHaveLength(50);
    expect(ranges[0]).toEqual([0, 0]);
    expect(ranges[49]).toEqual([98, 98]);
  });
});
