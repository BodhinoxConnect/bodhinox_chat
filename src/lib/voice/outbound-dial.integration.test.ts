// ca3-c on PostgreSQL through the real worker role, routes and jobs: a person is phoned at most once per call row, whatever crashes when, and never
// again without proof that nobody was reached. LiveKit is a fake fetch that counts the requests which would make a phone ring. The rules that allow a
// call exist only here, as an argument, and the tables' owner writes the requests. Every id, number and price is invented.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { istDay } from '@/lib/billing/reconciliation';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { answered, finish, grantCall, postVoice, q, ready, resetVoice, setUpVoice, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { mergeContacts } from '@/lib/contacts/merge';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { callEndedTx } from './call-ended';
import { lockCall } from './call-tokens';
import { deleteVoiceCall } from './delete-call';
import { setVoiceLineOutboundTrunk } from './lines';
import { runVoiceDial, runVoiceDialPlace, scheduleVoiceDials } from './outbound-dial';
import type { OutboundRules } from './outbound-rules';
import { clearLostDials } from './outbound-settle';
import { sweepVoiceData } from './retention';
import { runVoiceCallsSweep } from './sweep';
import { settleWallet } from './wallet/settle';

const STAFF = `dial-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const NUMBER = '919000012345';
const allow: OutboundRules = async () => null;
const newId = (start: string) => `${start}${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
const MINUTE = 60, LADDER = [30 * MINUTE, 120 * MINUTE, 1_440 * MINUTE];

interface Request { state: string; code: string | null; attempts: number; failures: number; call_id: string | null; number: string | null; wait: number; ended: boolean }
interface Call { id: string; status: string; reason: string | null; room: string }

describe.skipIf(!fixtureDatabaseUrls())('the dial of a call the AI makes on PostgreSQL (ca3-c)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant, trunk: string, contactId: string, minute = Date.now();
  const lines: string[] = [];
  const accounts = () => [a.accountId, b.accountId];
  /** What was sent to LiveKit, and what it answers to a dial and to a new room. */
  const livekit = { sent: [] as { method: string; body: Record<string, unknown> }[], dial: null as null | (() => Promise<Response>), room: null as null | (() => Promise<Response>) };
  const sentTo = (method: string) => livekit.sent.filter((s) => s.method === method).map((s) => s.body);
  const dials = () => sentTo('CreateSIPParticipant');
  const twirp = (status: number, code: string) => async () => new Response(JSON.stringify({ code }), { status });

  const contact = async (t: VoiceTenant, phone: string) => (await q<{ id: string }>(
    "INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Dial test') RETURNING id::text", [t.accountId, t.users.owner.userId, phone]))[0].id;
  const request = async (over: Record<string, unknown> = {}) => {
    const row = { account_id: a.accountId, contact_id: contactId, line_id: a.lineId, purpose: 'service', created_by: a.users.owner.userId, ...over };
    const names = Object.keys(row);
    return (await q<{ id: string }>(`INSERT INTO voice_call_requests(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id::text`, Object.values(row)))[0].id;
  };
  const of = async (id: string) => (await q<Request>(`SELECT state, code, attempts::int, start_failures::int AS failures, call_id::text, phone_number AS number,
    round(extract(epoch FROM next_at - now()))::int AS wait, ended_at IS NOT NULL AS ended FROM voice_call_requests WHERE id = $1`, [id]))[0];
  const calls = () => q<Call>('SELECT id::text, status, end_reason AS reason, livekit_call_id AS room FROM voice_calls WHERE account_id = $1 ORDER BY created_at', [a.accountId]);
  const intents = () => q<{ key: string; status: string }>("SELECT split_part(idempotency_key, ':', 4) AS key, status FROM outbound_intents WHERE account_id = $1 AND idempotency_key LIKE '%:voice-dial:%' ORDER BY created_at", [a.accountId]);
  const holds = async () => (await q<{ state: string }>('SELECT state FROM voice_wallet_holds WHERE account_id = $1 ORDER BY created_at', [a.accountId])).map((h) => h.state);
  const waiting = (id: string, seconds: number) => of(id).then((r) => { expect(r).toMatchObject({ state: 'waiting', number: null, ended: false }); expect(Math.abs(r.wait - seconds), `${r.wait} s`).toBeLessThan(20); return r; });
  const dueNow = (id: string) => q("UPDATE voice_call_requests SET next_at = now() - interval '1 second' WHERE id = $1", [id]);
  const age = (table: 'voice_calls' | 'voice_call_requests', id: string, interval: string) => (table === 'voice_calls'
    ? q(`UPDATE voice_calls SET started_at = started_at - $2::interval, answered_at = answered_at - $2::interval, ended_at = ended_at - $2::interval, last_event_at = last_event_at - $2::interval WHERE id = $1`, [id, interval])
    // The trigger writes updated_at, so without it.
    : (async () => { const db = await fixtureOwnerPool().connect(); try {
      await db.query('BEGIN'); await db.query("SET LOCAL session_replication_role = 'replica'");
      await db.query('UPDATE voice_call_requests SET updated_at = updated_at - $2::interval WHERE id = $1', [id, interval]); await db.query('COMMIT');
    } finally { db.release(); } })());

  const dial = (id: string, again = false) => runVoiceDial(a.accountId, id, again, allow);
  const place = (callId: string, rules = allow) => runVoiceDialPlace(a.accountId, callId, rules);
  /** The agent joins the newest room: its token. */
  const claim = async () => {
    const { metadata } = (sentTo('CreateRoom').at(-1)!.agents as { metadata: string }[])[0];
    const reply = await postVoice('claim', { claim: (JSON.parse(metadata) as { claim: string }).claim, service_version: 'test-1' });
    return { status: reply.status, token: reply.body.token as string };
  };
  const say = async (token: string, events: object[]) => { expect((await postVoice('turns', { turns: [], events }, token)).status).toBe(200); };
  /** The request is taken, and its agent waits for the phone. */
  const prepared = async (id: string) => {
    await dial(id);
    const { token } = await claim();
    await say(token, [ready()]);
    return { callId: (await of(id)).call_id!, token };
  };
  /** The phone rings. */
  const dialled = async (id: string) => { const call = await prepared(id); await place(call.callId); return call; };
  const NOBODY = { outcome: 'not_answered', ended_by: 'service' };
  const end = async (token: string, change: object, status = 200) => expect((await postVoice('finish', finish(change), token)).status).toBe(status);
  const busy = { ...NOBODY, reason: 'busy' };
  const talked = () => ({ outcome: 'ended', reason: 'caller_hung_up', answered_at_ms: Date.now() - 20_000, duration_seconds: 20 });
  /** No word came for three minutes. */
  const swept = async (callId: string) => { await age('voice_calls', callId, '181 seconds'); expect(await runVoiceCallsSweep(a.accountId)).toBe(1); };
  const openJobs = (type: string) => q<Job>('SELECT * FROM jobs WHERE tenant_id = $1 AND type = $2 ORDER BY created_at', [a.accountId, type]);

  beforeEach(async () => {
    for (const [name, value] of Object.entries({ VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true', VOICE_OUTBOUND_ENABLED: 'true',
      VOICE_DIALING_PAUSED: '', VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
      LIVEKIT_API_KEY: 'APItestkey0000', LIVEKIT_API_SECRET: 'test-only-livekit-secret-0123456789abcdefghij', VOICE_LIVEKIT_AGENT_NAME: 'bodhinox-voice',
      NEXT_PUBLIC_VOICE_LIVEKIT_URL: 'wss://bodhinox-test.livekit.cloud' })) vi.stubEnv(name, value);
    Object.assign(livekit, { sent: [], dial: null, room: null });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const method = url.split('/').at(-1)!;
      livekit.sent.push({ method, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      if (method === 'CreateSIPParticipant') return livekit.dial ? livekit.dial() : Response.json({ sip_call_id: `SCL_${randomBytes(6).toString('hex')}` });
      return method === 'CreateRoom' && livekit.room ? livekit.room() : Response.json({});
    });
    lines.length = 0;
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
    const pair = await createTenantPair({ label: 'voicedial' });
    [a, b] = [await setUpVoice(pair.a), await setUpVoice(pair.b)];
    await resetVoice([a, b]);
    trunk = `ST_${randomBytes(6).toString('hex')}`;
    await q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [a.accountId, newId('SA'), newId('CA'), STAFF, REASON]);
    await q("UPDATE voice_provider_accounts SET kyc_status = 'accepted', checked_at = now() WHERE account_id = $1", [a.accountId]);
    await q('SELECT crm_platform_voice_declaration_set($1, $2::date, $3, false, $4, $5, true)', [a.lineId, istDay(new Date()), 'REF-1', STAFF, REASON]);
    await setVoiceLineOutboundTrunk({ accountId: a.accountId }, a.lineId, trunk);
    await q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [600, STAFF, REASON]);
    await q('SELECT crm_platform_voice_wallet_entry($1, $2, $3, NULL, $4, $5, $6)', [a.accountId, 'credit', 1_000_000, randomUUID(), STAFF, REASON]);
    contactId = await contact(a, `+${NUMBER}`);
  }, 60_000);
  afterEach(async () => {
    // Never a number, a room, a contact or a call in a log, whatever the test did.
    const logged = lines.join('\n'), secret = a ? [NUMBER, NUMBER.slice(2), a.number, trunk, contactId, ...(await calls()).flatMap((c) => [c.id, c.room])] : [];
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    await q("DELETE FROM voice_webhook_receipts WHERE call_uuid LIKE 'dialtest-%'");
    await cleanupTenants(accounts());
    expect(secret.filter((value) => logged.includes(value))).toEqual([]);
  });
  afterAll(async () => { await closeFixture(); await disconnectDatabases(); });

  it('phones one person once: the room first, then the phone, and the talk ends the request', async () => {
    const id = await request();
    await dial(id);
    const [call] = await calls();
    expect(await of(id)).toMatchObject({ state: 'calling', code: null, attempts: 0, call_id: call.id, number: NUMBER });
    expect((await q('SELECT channel, direction, purpose, status, line_id::text, agent_id::text, contact_id::text, started_by::text, max_call_seconds FROM voice_calls WHERE id = $1', [call.id]))[0])
      .toMatchObject({ channel: 'pstn', direction: 'outbound', purpose: 'service', status: 'dialing', line_id: a.lineId, agent_id: a.agentId, contact_id: contactId, started_by: a.users.owner.userId });
    expect(call.room).toMatch(/^out_[0-9a-f-]{36}$/);
    expect(await holds()).toEqual(['open']);
    expect(livekit.sent.map((s) => s.method)).toEqual(['CreateRoom']);
    const { token } = await claim();
    expect(await openJobs('voice.dial_place')).toEqual([]);
    await say(token, [ready()]);
    expect(await openJobs('voice.dial_place')).toMatchObject([{ payload: { callId: call.id } }]);
    await place(call.id);
    expect(dials()).toMatchObject([{ sip_trunk_id: trunk, sip_call_to: `+${NUMBER}`, sip_number: `+${a.number}`, room_name: call.room }]);
    expect(await of(id)).toMatchObject({ state: 'calling', attempts: 1 });
    expect(await intents()).toEqual([{ key: call.id, status: 'accepted' }]);
    expect(Object.keys((await q<{ result: object }>('SELECT result FROM outbound_intents WHERE account_id = $1', [a.accountId]))[0].result)).toEqual(['sipCallId']);
    await say(token, [answered()]);
    await end(token, talked());
    expect(await of(id)).toMatchObject({ state: 'done', code: 'talked', number: null, ended: true });
    // Nobody confirmed the length yet: the money waits.
    await settleWallet(a.accountId);
    expect(await holds()).toEqual(['open']);
    // And the request is over for good.
    await dueNow(id);
    await dial(id);
    expect(dials()).toHaveLength(1);
  });

  it('the jobs as they really run use the real rules, which allow nothing', async () => {
    const id = await request(), job = (type: string, payload: object) => ({ id: randomUUID(), type, tenant_id: a.accountId, payload, attempts: 1, max_attempts: 5 }) as unknown as Job;
    await handleJob(job('voice.dial', { requestId: id }));
    expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'rules_missing', ended: true });
    const second = await request(), { callId } = await prepared(second);
    await handleJob(job('voice.dial_place', { callId }));
    expect(await of(second)).toMatchObject({ state: 'cancelled', code: 'rules_missing' });
    expect(dials()).toEqual([]);
  });

  describe('a killed or stalled worker', () => {
    it('before the room was made: the call is closed and nobody is phoned', async () => {
      // The first worker hangs in its request to LiveKit and wakes up after another one took the job.
      let wake!: (r: Response) => void;
      livekit.room = () => new Promise((resolve) => { wake = resolve; });
      const id = await request(), first = dial(id);
      await vi.waitFor(() => expect(sentTo('CreateRoom')).toHaveLength(1), { timeout: 10_000 });
      await dial(id, true);
      const [call] = await calls();
      expect(call).toMatchObject({ status: 'failed', reason: 'dispatch_failed' });
      expect(sentTo('DeleteRoom')).toEqual([{ room: call.room }]);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ code: 'dispatch_failed', attempts: 0, failures: 1 });
      expect((await claim()).status).toBe(409);
      wake(Response.json({}));
      await first;
      expect(await of(id)).toMatchObject({ state: 'waiting', failures: 1 });
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['released']);
      expect(await calls()).toHaveLength(1);
      expect(dials()).toEqual([]);
    });

    it('before the intent: the job runs again and dials once', async () => {
      const id = await request(), { callId } = await prepared(id);
      await place(callId);
      await place(callId);
      expect(dials()).toHaveLength(1);
    });

    it('after the intent, before the last check: proof that nobody was phoned', async () => {
      const id = await request(), { callId } = await prepared(id);
      await q("INSERT INTO outbound_intents(account_id, idempotency_key, status) VALUES($1, $2, 'dispatching')", [a.accountId, `${a.accountId}:voice-dial:${id}:${callId}`]);
      await place(callId);
      expect(await calls()).toMatchObject([{ status: 'failed', reason: 'dispatch_failed' }]);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ attempts: 0, failures: 1 });
      // No person is asked about it.
      expect(await intents()).toEqual([{ key: callId, status: 'failed' }]);
      expect(dials()).toEqual([]);
      // The next try is a new call with a key of its own.
      await dueNow(id);
      expect((await dialled(id)).callId).not.toBe(callId);
      expect(dials()).toHaveLength(1);
    });

    it('after the request was sent: one item for a person, no second dial, the money stays held', async () => {
      let lose!: (e: Error) => void;
      livekit.dial = () => new Promise((_, reject) => { lose = reject; });
      const id = await request(), { callId } = await prepared(id), first = place(callId);
      await vi.waitFor(() => expect(dials()).toHaveLength(1), { timeout: 10_000 });
      await place(callId);
      expect(await of(id)).toMatchObject({ state: 'unclear', code: 'dial_unclear', attempts: 1, number: NUMBER });
      expect(await intents()).toEqual([{ key: callId, status: 'dispatching' }]);
      lose(new Error('socket closed'));
      await first;
      expect(await intents()).toEqual([{ key: callId, status: 'unknown' }]);
      // The phone may be ringing: call and room are left alone.
      expect(await calls()).toMatchObject([{ status: 'dialing' }]);
      expect(sentTo('DeleteRoom')).toEqual([]);
      await swept(callId);
      expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['open']);
      // Nothing dials it again: not the job, not the clock, not another request for the same person.
      livekit.dial = null;
      await dueNow(id);
      for (const again of [false, true]) await dial(id, again);
      await place(callId);
      const other = await request();
      await dial(other);
      expect(await waiting(other, 2 * MINUTE)).toMatchObject({ code: 'contact_busy' });
      expect(dials()).toHaveLength(1);
      expect(await intents()).toHaveLength(1);
    });

    it('before the settling: the hourly clean-up does it', async () => {
      const id = await request(), { callId } = await dialled(id);
      await q("UPDATE voice_calls SET status = 'failed', end_reason = 'busy', ended_at = now(), ended_by = 'service' WHERE id = $1", [callId]);
      await clearLostDials(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'calling' });
      await age('voice_calls', callId, '11 minutes');
      await clearLostDials(a.accountId);
      expect(await waiting(id, LADDER[0])).toMatchObject({ code: 'busy' });
    });

    it('a stalled worker cannot dial a call that was closed since', async () => {
      const id = await request(), { callId } = await prepared(id);
      await swept(callId);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ failures: 1 });
      await place(callId);
      expect(dials()).toEqual([]);
      expect(await of(id)).toMatchObject({ state: 'waiting', failures: 1 });
    });

    it('nor one whose request could not be settled and still points at it', async () => {
      const id = await request({ start_failures: 20 }), { callId } = await prepared(id);
      await swept(callId);
      expect(await of(id)).toMatchObject({ state: 'calling', call_id: callId });
      await place(callId);
      expect(dials()).toEqual([]);
    });

    it('the dial, the end, the sweep and the clean-up of one call at the same time leave one clear result', async () => {
      for (let round = 0; round < 8; round++) {
        const id = await request(), before = dials().length, { callId, token } = await prepared(id);
        await age('voice_calls', callId, '181 seconds');
        await Promise.all([place(callId), end(token, busy), runVoiceCallsSweep(a.accountId), clearLostDials(a.accountId), dial(id, true), place(callId)]);
        const made = dials().length - before, result = await of(id);
        expect(made).toBeLessThanOrEqual(1);
        // Dialled: only the word busy leads to a next try, on the ladder. Not dialled: a start that failed, or was refused.
        expect(result).toMatchObject({ state: 'waiting', attempts: made, failures: 1 - made, number: null });
        await q('DELETE FROM voice_call_requests WHERE id = $1', [id]);
      }
      expect((await intents()).filter((i) => i.status !== 'accepted' && i.status !== 'failed')).toEqual([]);
    });

    it('a call is dialled once even when its send record is gone', async () => {
      const id = await request(), { callId } = await dialled(id);
      await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
      await place(callId);
      expect(dials()).toHaveLength(1);
      expect(await of(id)).toMatchObject({ state: 'unclear', attempts: 1 });
    });
  });

  it('ten runs of each job dial once, one after another and all at the same time', async () => {
    const id = await request();
    await Promise.all(Array.from({ length: 10 }, () => dial(id)));
    expect(await calls()).toHaveLength(1);
    const { token } = await claim();
    await say(token, [ready()]);
    const callId = (await of(id)).call_id!;
    await Promise.all(Array.from({ length: 10 }, () => place(callId)));
    for (let i = 0; i < 10; i++) { await place(callId); await dial(id, i > 0); }
    expect(dials()).toHaveLength(1);
    expect(await calls()).toMatchObject([{ status: 'dialing' }]);
    expect(await intents()).toMatchObject([{ status: 'accepted' }]);
    expect((await of(id)).attempts).toBe(1);
  });

  it('two requests for one person at the same time give one live call, also under two contacts', async () => {
    const twin = await contact(a, '+91 0 90000 12345');
    for (const second of [contactId, twin]) {
      const ids = [await request(), await request({ contact_id: second })];
      await Promise.all(ids.map((id) => dial(id)));
      const states = await Promise.all(ids.map(of));
      expect(states.map((r) => r.state).sort()).toEqual(['calling', 'waiting']);
      expect(states.find((r) => r.state === 'waiting')).toMatchObject({ code: 'contact_busy', attempts: 0, failures: 0 });
      // The refused one left no call and no money behind.
      expect(await calls()).toHaveLength(1);
      expect(await holds()).toHaveLength(1);
      await q('DELETE FROM voice_call_requests WHERE account_id = $1', [a.accountId]);
      await q('DELETE FROM voice_calls WHERE account_id = $1', [a.accountId]);
      await q('DELETE FROM voice_wallet_holds WHERE account_id = $1', [a.accountId]);
    }
  });

  it('follows the ladder after busy, gives the money back each time, and stops after the fourth dial', async () => {
    const id = await request();
    for (const [i, reason] of ['busy', 'not_answered', 'voicemail', 'busy'].entries()) {
      await dueNow(id);
      const { token } = await dialled(id);
      await end(token, reason === 'voicemail' ? { outcome: 'ended', ended_by: 'agent', reason, answered_at_ms: Date.now() - 3_000, duration_seconds: 3 } : { ...NOBODY, reason });
      if (i < 3) expect(await waiting(id, LADDER[i])).toMatchObject({ code: reason, attempts: i + 1, failures: 0 });
    }
    expect(await of(id)).toMatchObject({ state: 'done', code: 'not_reached', attempts: 4 });
    expect(dials()).toHaveLength(4);
    await settleWallet(a.accountId);
    // The voicemail was answered, so it waits for the phone company's word.
    expect(await holds()).toEqual(['released', 'released', 'open', 'released']);
    expect(await q('SELECT 1 FROM voice_wallet_ledger WHERE account_id = $1 AND kind = $2', [a.accountId, 'call'])).toEqual([]);
  });

  describe('the last check, between ready and the dial', () => {
    const CHANGES: [code: string, state: string, wait: number | null, change: () => unknown][] = [
      ['paused', 'waiting', 5, () => vi.stubEnv('VOICE_DIALING_PAUSED', 'yes')],
      ['switch_off', 'waiting', 5, () => vi.stubEnv('VOICE_OUTBOUND_ENABLED', '')],
      ['do_not_call', 'cancelled', null, () => q("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'staff')", [a.accountId, NUMBER])],
      ['contact_blocked', 'cancelled', null, () => q('UPDATE contacts SET blocked_at = now() WHERE id = $1', [contactId])],
      ['line_not_active', 'waiting', 30, () => q("UPDATE voice_lines SET status = 'paused' WHERE id = $1", [a.lineId])],
      ['no_price', 'waiting', 30, () => q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF])],
      ['no_price', 'waiting', 30, () => q("UPDATE voice_wallet_holds SET state = 'released', reason = 'failed', settled_at = now() WHERE account_id = $1", [a.accountId])],
      ['not_configured', 'waiting', 30, () => vi.stubEnv('LIVEKIT_API_KEY', '')],
      ['number_changed', 'waiting', 2, () => q("UPDATE contacts SET phone = '+919000054321' WHERE id = $1", [contactId])],
      ['agent_changed', 'waiting', 2, async () => {
        const [{ id }] = await q<{ id: string }>("INSERT INTO ai_agents(account_id, name, instructions, enabled) VALUES($1, 'Second', 'Answer.', true) RETURNING id::text", [a.accountId]);
        await q('INSERT INTO voice_agent_profiles(account_id, agent_id, enabled) VALUES($1, $2, true)', [a.accountId, id]);
        await q('UPDATE voice_lines SET agent_id = $2 WHERE id = $1', [a.lineId, id]);
      }],
      ['too_late', 'waiting', 2, () => q("UPDATE voice_call_events SET created_at = created_at - interval '16 seconds' WHERE account_id = $1 AND kind = 'ready'", [a.accountId])],
    ];
    it.each(CHANGES)('%s: nobody is phoned, the call and its room are closed, and the money comes back', async (code, state, wait, change) => {
      const id = await request(), { callId, token } = await prepared(id);
      await change();
      await place(callId);
      expect(dials()).toEqual([]);
      const [call] = await calls();
      expect(call).toMatchObject({ status: 'failed', reason: code });
      if (wait === null) expect(await of(id)).toMatchObject({ state, code, number: null, ended: true });
      else expect(await waiting(id, wait * MINUTE)).toMatchObject({ code, attempts: 0, failures: wait === 2 ? 1 : 0 });
      expect(sentTo('DeleteRoom')).toEqual(code === 'not_configured' ? [] : [{ room: call.room }]);
      expect(await intents()).toEqual([{ key: callId, status: 'failed' }]);
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['released']);
      // The agent's own word comes later and changes nothing.
      const before = await of(id);
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'not_dialled' });
      expect({ ...await of(id), wait: 0 }).toEqual({ ...before, wait: 0 });
    });

    it('counts the 15 s from the first ready and by our clock', async () => {
      const id = await request(), { callId, token } = await prepared(id);
      await q("UPDATE voice_call_events SET created_at = created_at - interval '16 seconds' WHERE account_id = $1 AND kind = 'ready'", [a.accountId]);
      await say(token, [{ ...ready('again'), at_ms: Date.now() + 50_000 }]);
      await place(callId);
      expect(await calls()).toMatchObject([{ reason: 'too_late' }]);
      expect(dials()).toEqual([]);
    });

    it('a request that went with its contact is not dialled', async () => {
      const id = await request(), { callId } = await prepared(id);
      await q('DELETE FROM contacts WHERE id = $1', [contactId]);
      await place(callId);
      expect(await of(id)).toBeUndefined();
      expect(await calls()).toMatchObject([{ status: 'failed', reason: 'request_gone' }]);
      expect(dials()).toEqual([]);
    });
  });

  describe('before the call is made', () => {
    const nothing = async () => { expect(await calls()).toEqual([]); expect(await holds()).toEqual([]); expect(livekit.sent).toEqual([]); };
    it('refuses without a price, without balance, without settings, and after its time', async () => {
      const id = await request();
      const refused = async (code: string, seconds: number) => { await dueNow(id); await dial(id); expect(await waiting(id, seconds)).toMatchObject({ code, attempts: 0, failures: 0 }); await nothing(); };
      vi.stubEnv('LIVEKIT_API_SECRET', '');
      await refused('not_configured', 30 * MINUTE);
      vi.stubEnv('LIVEKIT_API_SECRET', 'test-only-livekit-secret-0123456789abcdefghij');
      vi.stubEnv('VOICE_DIALING_PAUSED', '1');
      await refused('paused', 5 * MINUTE);
      vi.stubEnv('VOICE_DIALING_PAUSED', '');
      await q('SELECT crm_platform_voice_wallet_entry($1, $2, $3, NULL, $4, $5, $6)', [a.accountId, 'correction', 999_900, randomUUID(), STAFF, REASON]);
      await refused('no_balance', 30 * MINUTE);
      await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
      await refused('no_price', 30 * MINUTE);
      await q("UPDATE voice_call_requests SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
      await dueNow(id);
      await dial(id);
      expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'expired', ended: true });
      await nothing();
    });

    it('waits while the person talks with us, in any way we can see', async () => {
      const id = await request(), config = await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id, user_id, phone_number_id, access_token) VALUES($1, $2, $3, 'x') RETURNING id::text`,
        [a.accountId, a.users.owner.userId, randomUUID()]);
      const insertCall = (contact: string | null, phone: string | null, over = '') => q(`INSERT INTO voice_calls(account_id, channel, direction, purpose, status, contact_id, remote_phone, livekit_call_id, max_call_seconds)
        VALUES($1, 'pstn', ${over || "'inbound', 'inbound', 'ringing'"}, $2, $3, $4, 300)`, [a.accountId, contact, phone, `SCL_${randomUUID()}`]);
      const twin = await contact(a, '+91 0 90000 12345');
      const cases: [string, () => unknown][] = [
        ['on WhatsApp', () => q(`INSERT INTO whatsapp_calls(account_id, whatsapp_config_id, meta_call_id, direction, status, contact_id, started_at, last_event_at)
          VALUES($1, $2, $3, 'inbound', 'accepted', $4, now(), now())`, [a.accountId, config[0].id, randomUUID(), contactId])],
        ['in a call to us', () => insertCall(contactId, null)],
        ['under another contact', () => insertCall(twin, null)],
        ['as an unknown caller', () => insertCall(null, `910${NUMBER.slice(2)}`)],
        ['in a call of ours whose contact is gone', () => insertCall(null, null, "'outbound', 'service', 'dialing'")],
        ['after the sweep closed the call', async () => {
          await grantCall(a, { caller_number: `+${NUMBER}` });
          await q("UPDATE voice_calls SET status = 'unknown', ended_at = now(), ended_by = 'sweep' WHERE account_id = $1", [a.accountId]);
        }],
      ];
      for (const [name, cause] of cases) {
        await cause();
        await dueNow(id);
        await dial(id);
        expect(await waiting(id, 2 * MINUTE), name).toMatchObject({ code: 'contact_busy' });
        for (const table of ['whatsapp_calls', 'voice_calls']) await q(`DELETE FROM ${table} WHERE account_id = $1`, [a.accountId]);
      }
      expect(livekit.sent).toEqual([]);
      await dueNow(id);
      await dial(id);
      expect(await of(id)).toMatchObject({ state: 'calling' });
    });

    it('does nothing for a request of another workspace, and nothing before its time', async () => {
      const id = await request();
      await runVoiceDial(b.accountId, id, true, allow);
      expect(await of(id)).toMatchObject({ state: 'waiting', code: null });
      await q("UPDATE voice_call_requests SET next_at = now() + interval '1 minute' WHERE id = $1", [id]);
      await dial(id);
      await nothing();
      await dueNow(id);
      const { callId } = await prepared(id);
      await runVoiceDialPlace(b.accountId, callId, allow);
      expect(dials()).toEqual([]);
      expect(await of(id)).toMatchObject({ state: 'calling' });
    });
  });

  describe('who answered is never phoned again', () => {
    it('also when the answer comes after the word busy, and after a start that failed in between', async () => {
      const id = await request(), { token } = await dialled(id);
      await end(token, busy);
      await waiting(id, LADDER[0]);
      // The next try fails before its dial, so the answered call is not the last one any more.
      livekit.room = twirp(500, 'internal');
      await dueNow(id);
      await dial(id);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ code: 'dispatch_failed' });
      livekit.room = null;
      await dueNow(id);
      const { callId } = await prepared(id);
      await say(token, [answered()]);
      await place(callId);
      expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
      expect(dials()).toHaveLength(1);
      // The same, found before a call is made.
      const second = await request(), first = await dialled(second);
      await end(first.token, busy);
      await say(first.token, [answered()]);
      await dueNow(second);
      await dial(second);
      expect(await of(second)).toMatchObject({ state: 'done', code: 'talked' });
      expect(dials()).toHaveLength(2);
    });

    it('also when only the phone company says so', async () => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      expect(await of(id)).toMatchObject({ state: 'unclear', code: 'service_error' });
      // As provider-status.ts stores it for a call of ours that had ended: the proof, and an event that changes no status.
      await q('UPDATE voice_calls SET provider_confirmed_at = now(), provider_duration_seconds = 30 WHERE id = $1', [callId]);
      await q("INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at) VALUES($1, $2, 'plivo:x:ended', 'ended', 'provider', false, now())", [a.accountId, callId]);
      await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => callEndedTx(tx, a.accountId, callId), getWorkerPrisma());
      expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
    });

    it('also when the talk broke off, or its end was refused', async () => {
      const broken = await request(), one = await dialled(broken);
      await say(one.token, [answered()]);
      await end(one.token, { outcome: 'failed', ended_by: 'service', reason: 'provider_error' });
      expect(await of(broken)).toMatchObject({ state: 'done', code: 'talked' });
      const refused = await request(), two = await dialled(refused);
      await end(two.token, { ...busy, answered_at_ms: Date.now(), duration_seconds: 5 }, 422);
      expect(await of(refused)).toMatchObject({ state: 'calling' });
      await age('voice_calls', two.callId, '1 hour');
      await runVoiceCallsSweep(a.accountId);
      expect(await calls()).toMatchObject([{}, { status: 'unknown', reason: 'no_word' }]);
      expect(await of(refused)).toMatchObject({ state: 'done', code: 'talked' });
    });
  });

  describe('the end of a call that comes late, twice or not at all', () => {
    it.each([['busy', busy, 'waiting', 'busy'], ['a talk', null, 'done', 'talked']] as const)('after the sweep: %s settles the unclear request, once', async (_name, body, state, code) => {
      const id = await request(), { callId, token } = await dialled(id);
      await swept(callId);
      expect(await of(id)).toMatchObject({ state: 'unclear', code: 'no_word', number: NUMBER });
      await end(token, body ?? talked());
      const settled = await of(id);
      expect(settled).toMatchObject({ state, code, number: null, attempts: 1 });
      await end(token, body ?? talked());
      await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => callEndedTx(tx, a.accountId, callId), getWorkerPrisma());
      expect({ ...await of(id), wait: 0 }).toEqual({ ...settled, wait: 0 });
    });

    it('an old end does not touch the next try', async () => {
      const id = await request(), first = await dialled(id);
      await end(first.token, busy);
      await dueNow(id);
      const second = await dialled(id);
      await end(first.token, talked());
      await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => callEndedTx(tx, a.accountId, first.callId), getWorkerPrisma());
      expect(await of(id)).toMatchObject({ state: 'calling', call_id: second.callId, number: NUMBER, attempts: 2 });
    });

    it.each(['not_dialled', 'service_error'])('"%s" after a dial is no proof: unclear, until the hourly clean-up ends it without a new dial', async (reason) => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, { outcome: 'failed', ended_by: 'service', reason });
      expect(await of(id)).toMatchObject({ state: 'unclear', code: reason, number: NUMBER });
      await age('voice_calls', callId, '2 hours 50 minutes');
      await sweepVoiceData(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'unclear' });
      await age('voice_calls', callId, '15 minutes');
      await sweepVoiceData(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'done', code: 'no_word', number: null, ended: true });
    });

    it('settles a dial that was unclear by what the call proves, also when LiveKit answers after that', async () => {
      livekit.dial = twirp(503, 'unavailable');
      const id = await request(), one = await dialled(id);
      expect(await of(id)).toMatchObject({ state: 'unclear', code: 'dial_unclear' });
      expect(await intents()).toMatchObject([{ status: 'unknown' }]);
      await end(one.token, busy);
      await waiting(id, LADDER[0]);
      expect(await intents()).toMatchObject([{ status: 'accepted' }]);
      let lose!: (e: Error) => void;
      livekit.dial = () => new Promise((_, reject) => { lose = reject; });
      await dueNow(id);
      const two = await prepared(id), running = place(two.callId);
      await vi.waitFor(() => expect(dials()).toHaveLength(2), { timeout: 10_000 });
      await end(two.token, busy);
      lose(new Error('socket closed'));
      await running;
      expect(await waiting(id, LADDER[1])).toMatchObject({ code: 'busy', attempts: 2 });
      expect((await intents()).map((i) => i.status)).toEqual(['accepted', 'accepted']);
    });
  });

  it('a refusal of LiveKit or a failed trunk is tried again after 10 minutes, and the fifth failed start ends the request', async () => {
    const id = await request();
    for (let i = 1; i <= 4; i++) {
      livekit.dial = i % 2 ? twirp(404, 'not_found') : null;
      await dueNow(id);
      const { callId, token } = await dialled(id);
      if (i % 2) expect((await intents()).find((x) => x.key === callId)).toMatchObject({ status: 'failed' });
      else await end(token, { outcome: 'failed', ended_by: 'service', reason: 'dial_failed' });
      expect(await waiting(id, 10 * MINUTE)).toMatchObject({ code: i % 2 ? 'dial_refused' : 'dial_failed', attempts: 0, failures: i });
    }
    livekit.room = twirp(500, 'internal');
    await dueNow(id);
    await dial(id);
    expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'could_not_start', failures: 5, ended: true });
    await settleWallet(a.accountId);
    expect(new Set(await holds())).toEqual(new Set(['released']));
  });

  it('a refused claim is a wait, not a failed start', async () => {
    const id = await request();
    await dial(id);
    vi.stubEnv('VOICE_MAX_LIVE_CALLS_PER_WORKSPACE', '1');
    expect((await claim()).status).toBe(409);
    expect(await waiting(id, 2 * MINUTE)).toMatchObject({ code: 'workspace_busy', failures: 0 });
  });

  it('a fault in the settling never stops a call from ending', async () => {
    const id = await request({ start_failures: 20 }), { callId, token } = await dialled(id);
    // One more than the table allows.
    await end(token, { outcome: 'failed', ended_by: 'service', reason: 'dial_failed' });
    expect(await calls()).toMatchObject([{ id: callId, status: 'failed', reason: 'dial_failed' }]);
    expect(await of(id)).toMatchObject({ state: 'calling', number: NUMBER });
    expect(lines.join()).toContain('a dial was not settled');
  });

  describe('the hourly clean-up', () => {
    it('frees the number of a request whose call was deleted, but never one that a person is asked about', async () => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      await deleteVoiceCall({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, callId);
      expect(await of(id)).toMatchObject({ state: 'unclear', call_id: null, number: NUMBER });
      await clearLostDials(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'unclear' });
      await age('voice_call_requests', id, '61 minutes');
      await q("UPDATE outbound_intents SET status = 'unknown' WHERE account_id = $1", [a.accountId]);
      await clearLostDials(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'unclear' });
      await q("UPDATE outbound_intents SET status = 'accepted' WHERE account_id = $1", [a.accountId]);
      await clearLostDials(b.accountId);
      expect(await of(id)).toMatchObject({ state: 'unclear' });
      await clearLostDials(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'done', code: 'no_word', number: null });
    });
  });

  /** Until so many statements of this database wait for a lock. */
  const blocked = (n: number) => vi.waitFor(async () => expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"))[0].n)
    .toBeGreaterThanOrEqual(n), { timeout: 10_000, interval: 50 });

  describe('erasing the contact', () => {
    const erase = (id = contactId) => runContactErasure(a.accountId, { contactId: id, requestedBy: a.users.owner.userId }, randomUUID());
    /** Every table of this workspace that still holds the number or the name, whatever the column. */
    const traces = async () => {
      const tables = await q<{ t: string; c: string }>(`SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name IN ('account_id', 'tenant_id') AND c.data_type = 'uuid'`);
      return (await q<{ t: string }>(tables.map(({ t, c }) => `SELECT '${t}' AS t FROM "${t}" x WHERE x."${c}" = $1 AND (x::text LIKE $2 OR x::text LIKE '%Dial test%')`).join(' UNION '), [a.accountId, `%${NUMBER.slice(2)}%`])).map((r) => r.t);
    };
    const requests = () => q('SELECT id FROM voice_call_requests WHERE account_id = $1', [a.accountId]);
    /** Nothing is left, and neither a job that was queued before nor the clean-up brings anything back or phones anybody. */
    const gone = async (id: string, callId?: string) => {
      const before = dials().length;
      expect(await traces()).toEqual([]);
      for (const again of [false, true]) await dial(id, again);
      if (callId) for (let i = 0; i < 2; i++) await place(callId);
      await runVoiceCallsSweep(a.accountId);
      await clearLostDials(a.accountId);
      expect(await requests()).toEqual([]);
      expect(await calls()).toEqual([]);
      expect(dials()).toHaveLength(before);
      expect(await traces()).toEqual([]);
    };
    /** The person is saved anew with a request of their own, while the old phone may ring; and 20 minutes after the dial. */
    const heldBack = async () => {
      const before = dials().length;
      contactId = await contact(a, `+${NUMBER}`);
      const id = await request();
      await dial(id);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ code: 'contact_busy', attempts: 0, failures: 0 });
      expect(await calls()).toEqual([]);
      await q("UPDATE outbound_intents SET created_at = created_at - interval '19 minutes' WHERE account_id = $1", [a.accountId]);
      await dueNow(id);
      await dial(id);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ code: 'contact_busy' });
      expect(dials()).toHaveLength(before);
      await q("UPDATE outbound_intents SET created_at = created_at - interval '2 minutes' WHERE account_id = $1", [a.accountId]);
      await dueNow(id);
      livekit.dial = null;
      await dialled(id);
      expect(dials()).toHaveLength(before + 1);
    };

    it('while it waits: the queued job finds nothing', async () => {
      const id = await request();
      expect(await traces()).toContain('contacts');
      expect(await erase()).toMatchObject({ contacts: 1, voiceRequests: 1, voiceCalls: 0 });
      await gone(id);
      expect(livekit.sent).toEqual([]);
    });

    it('before the phone is dialled: the queued dial finds nothing, the money comes back, and nobody else has to wait', async () => {
      const id = await request(), { callId, token } = await prepared(id);
      expect(await erase()).toMatchObject({ voiceRequests: 1, voiceCalls: 1 });
      await gone(id, callId);
      expect(dials()).toEqual([]);
      expect((await postVoice('finish', finish({ outcome: 'failed', ended_by: 'service', reason: 'not_dialled' }), token)).status).toBe(401);
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['released']);
      contactId = await contact(a, `+${NUMBER}`);
      await dialled(await request());
      expect(dials()).toHaveLength(1);
    });

    it.each(['ringing', 'talking'])('while the phone is %s: the service is told, the money is settled, and the number is not phoned again for 20 minutes', async (state) => {
      const id = await request(), { callId, token } = await dialled(id);
      if (state === 'talking') await say(token, [answered()]);
      expect(await traces()).toContain('voice_call_requests');
      expect(await erase()).toMatchObject({ voiceRequests: 1, voiceCalls: 1 });
      // 401 is what makes the service hang up, as in a call that came in.
      expect((await postVoice('turns', { turns: [], events: [answered()] }, token)).status).toBe(401);
      expect((await postVoice('finish', finish(talked()), token)).status).toBe(401);
      await gone(id, callId);
      expect(await intents()).toEqual([{ key: callId, status: 'accepted' }]);
      expect(await q('SELECT DISTINCT result FROM outbound_intents WHERE account_id = $1', [a.accountId])).toEqual([{ result: {} }]);
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['released']);
      await heldBack();
    });

    it('while LiveKit is still asked: its answer brings nothing back', async () => {
      let reply!: (r: Response) => void;
      livekit.dial = () => new Promise((resolve) => { reply = resolve; });
      const id = await request(), { callId } = await prepared(id), running = place(callId);
      await vi.waitFor(() => expect(dials()).toHaveLength(1), { timeout: 10_000 });
      await erase();
      reply(Response.json({ sip_call_id: 'SCL_lateanswer' }));
      await running;
      await gone(id, callId);
      expect(await q('SELECT status, result FROM outbound_intents WHERE account_id = $1', [a.accountId])).toEqual([{ status: 'accepted', result: {} }]);
      await heldBack();
    });

    it('while it is unclear, also when the call has ended', async () => {
      livekit.dial = twirp(503, 'unavailable');
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
      await erase();
      await gone(id, callId);
      // The item for a person stays, with ids only.
      expect(await intents()).toEqual([{ key: callId, status: 'unknown' }]);
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['released']);
      await heldBack();
    });

    it('while it is unclear and its call was deleted before: the send record is found by the request', async () => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      await deleteVoiceCall({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, callId);
      expect(await erase()).toMatchObject({ voiceRequests: 1, voiceCalls: 0 });
      await gone(id, callId);
      expect(await q('SELECT status, result FROM outbound_intents WHERE account_id = $1', [a.accountId])).toEqual([{ status: 'accepted', result: {} }]);
      await heldBack();
    });

    it('a talk that had ended is still charged', async () => {
      const id = await request(), { token } = await dialled(id);
      await say(token, [answered()]);
      await end(token, talked());
      await erase();
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['charged']);
      expect(await q('SELECT seconds FROM voice_wallet_ledger WHERE account_id = $1 AND kind = $2', [a.accountId, 'call'])).toEqual([{ seconds: 20 }]);
    });

    it('leaves the requests of another contact with the same number, and those of another workspace', async () => {
      const twin = await contact(a, '+91 0 90000 12345'), other = await contact(b, `+${NUMBER}`);
      const own = await request(), running = await request({ contact_id: twin }), foreign = await request({ account_id: b.accountId, contact_id: other, line_id: b.lineId, created_by: null });
      const { callId } = await prepared(running);
      expect(await erase()).toMatchObject({ voiceRequests: 1, voiceCalls: 0 });
      expect(await of(own)).toBeUndefined();
      expect(await of(foreign)).toMatchObject({ state: 'waiting' });
      expect(await of(running)).toMatchObject({ state: 'calling', number: NUMBER });
      await place(callId);
      expect(dials()).toHaveLength(1);
    });

    it('a contact or a call that is only deleted stops no other dial once the call is over', async () => {
      const id = await request(), first = await dialled(id), next = await request({ contact_id: await contact(a, '+919000054321') });
      await end(first.token, busy);
      await deleteVoiceCall({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, first.callId);
      await dialled(next);
      expect(dials()).toHaveLength(2);
    });

    it('another request that waits for the number while the erasure runs is not dialled either', async () => {
      const id = await request(), { token } = await dialled(id), twin = await request({ contact_id: await contact(a, '+91 0 90000 12345') });
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      const db = await fixtureOwnerPool().connect();
      try {
        // The erasure stops between the delete of the request and its commit.
        await db.query('BEGIN');
        await db.query('LOCK TABLE webhook_failed_payloads IN SHARE MODE');
        const erased = erase();
        await blocked(1);
        const second = dial(twin);
        await blocked(2);
        await db.query('COMMIT');
        await Promise.all([erased, second]);
      } finally { db.release(); }
      expect(await waiting(twin, 2 * MINUTE)).toMatchObject({ code: 'contact_busy', attempts: 0, failures: 0 });
      expect(await calls()).toEqual([]);
      expect(await holds()).toHaveLength(1);
      expect(dials()).toHaveLength(1);
    });

    it('at the same moment as the start of a call: nothing is left and nobody is phoned', async () => {
      for (let round = 0; round < 8; round++) {
        const id = await request();
        await Promise.all(round % 2 ? [erase(), dial(id)] : [dial(id), erase()]);
        await gone(id);
        contactId = await contact(a, `+${NUMBER}`);
      }
      expect(dials()).toEqual([]);
      await settleWallet(a.accountId);
      expect((await holds()).filter((state) => state !== 'released')).toEqual([]);
    });

    it('at the same moment as the dial, the end, the sweep and the clean-up: nothing is left, and at most one dial', async () => {
      for (let round = 0; round < 8; round++) {
        const id = await request(), before = dials().length, { callId, token } = await prepared(id);
        await age('voice_calls', callId, '181 seconds');
        const [status] = await Promise.all([postVoice('finish', finish(busy), token).then((r) => r.status), place(callId), erase(), runVoiceCallsSweep(a.accountId), clearLostDials(a.accountId), dial(id, true)]);
        expect([200, 401]).toContain(status);
        expect(dials().length - before).toBeLessThanOrEqual(1);
        await gone(id, callId);
        await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
        contactId = await contact(a, `+${NUMBER}`);
      }
      expect(lines.join()).not.toContain('not settled');
      await settleWallet(a.accountId);
      expect((await holds()).filter((state) => state !== 'released')).toEqual([]);
    });
  });

  // crm_merge_contacts refuses to run at all for an owner that row security binds (20270221600000).
  describe('merging the contact', () => {
    const merge = (keep: string) => mergeContacts({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, keep, contactId);
    const contactOf = async (id: string) => (await q<{ id: string }>('SELECT contact_id::text AS id FROM voice_call_requests WHERE id = $1', [id]))[0].id;
    const canMerge = async () => (await q<{ free: boolean }>("SELECT r.rolsuper OR r.rolbypassrls AS free FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.proname = 'crm_merge_contacts'"))[0].free;

    it('during a call: the call is settled on the contact that stays, whose own request waits for its end', async () => {
      if (!await canMerge()) return;
      const keep = await contact(a, ''), id = await request(), own = await request({ contact_id: keep }), { token } = await dialled(id);
      await merge(keep);
      expect(await contactOf(id)).toBe(keep);
      await dial(own);
      expect(await waiting(own, 2 * MINUTE)).toMatchObject({ code: 'contact_busy' });
      await end(token, busy);
      await waiting(id, LADDER[0]);
      // An answer that comes late still counts: the calls moved too.
      await say(token, [answered()]);
      await dueNow(id);
      await dial(id);
      expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
      expect(dials()).toHaveLength(1);
    });

    // The merge has the request and waits for the call, the settling has the call and waits for the request. PostgreSQL ends the one that looks first, a second after it began to wait.
    it.each([['merge', 0], ['settling', 1_300]] as const)('at the same moment as the settling: PostgreSQL ends the %s, nothing is lost, and it is done again', async (loser, pause) => {
      if (!await canMerge()) return;
      const keep = await contact(a, ''), id = await request(), { callId } = await dialled(id);
      await q("UPDATE voice_calls SET status = 'failed', end_reason = 'busy', ended_at = now(), ended_by = 'service' WHERE id = $1", [callId]);
      let merged!: Promise<string>;
      await withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => {
        await lockCall(tx, callId);
        merged = merge(keep).then(() => 'done', () => 'ended');
        await blocked(1);
        await new Promise((resolve) => { setTimeout(resolve, pause); });
        await callEndedTx(tx, a.accountId, callId);
      }, getWorkerPrisma());
      if (loser === 'merge') {
        expect(await merged).toBe('ended');
        expect(await contactOf(id)).toBe(contactId);
        await waiting(id, LADDER[0]);
        await merge(keep);
      } else {
        expect(await merged).toBe('done');
        expect(lines.join()).toContain('a dial was not settled');
        expect(await of(id)).toMatchObject({ state: 'calling', number: NUMBER });
        await age('voice_calls', callId, '11 minutes');
        await clearLostDials(a.accountId);
      }
      expect(await contactOf(id)).toBe(keep);
      expect(await waiting(id, LADDER[0])).toMatchObject({ code: 'busy', attempts: 1 });
      expect(await q('SELECT contact_id::text AS id FROM voice_calls WHERE id = $1', [callId])).toEqual([{ id: keep }]);
      expect(dials()).toHaveLength(1);
    });
  });

  describe('the clock', () => {
    const tick = () => scheduleVoiceDials(minute += 60_000);
    const jobs = async (id: string) => (await openJobs('voice.dial')).filter((job) => (job.payload as { requestId: string }).requestId === id);
    it('queues each due request once, and nothing while calls out are off or paused', async () => {
      const due = await request(), later = await request({ next_at: new Date(Date.now() + 60_000) });
      vi.stubEnv('VOICE_OUTBOUND_ENABLED', '');
      expect(await tick()).toBe(0);
      vi.stubEnv('VOICE_OUTBOUND_ENABLED', 'true');
      vi.stubEnv('VOICE_DIALING_PAUSED', 'ja');
      expect(await tick()).toBe(0);
      vi.stubEnv('VOICE_DIALING_PAUSED', '');
      for (let i = 0; i < 3; i++) await tick();
      expect(await jobs(due)).toMatchObject([{ status: 'pending', max_attempts: 5, tenant_id: a.accountId }]);
      expect(await jobs(later)).toEqual([]);
    });
    it.each(['failed', 'done'])('a due request whose job is %s is not hidden behind its key', async (status) => {
      const id = await request();
      await tick();
      await q('UPDATE jobs SET status = $2 WHERE id = $1', [(await jobs(id))[0].id, status]);
      await tick();
      await waiting(id, 30 * MINUTE);
      await dueNow(id);
      await tick();
      expect(await jobs(id)).toHaveLength(2);
    });
  });
});
