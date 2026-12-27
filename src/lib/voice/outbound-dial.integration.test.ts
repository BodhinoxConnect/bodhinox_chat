// ca3-c on PostgreSQL through the real worker role, routes and jobs: a person is phoned at most once per call row, whatever crashes when, and never
// again without proof that nobody was reached. LiveKit is a fake fetch that counts the requests which would make a phone ring. The rules that allow a
// call exist only here, as an argument, and the tables' owner writes the requests. Every id, number and price is invented.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { istDay } from '@/lib/billing/reconciliation';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { answered, finish, grantCall, postVoice, q, ready, resetVoice, setUpVoice, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { mergeContacts } from '@/lib/contacts/merge';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { callEndedTx } from './call-ended';
import { lockCall } from './call-tokens';
import { deleteVoiceCall } from './delete-call';
import { setVoiceLineOutboundTrunk } from './lines';
import { runVoiceDial, runVoiceDialPlace, scheduleVoiceDials } from './outbound-dial';
import { runVoiceDialLookup } from './outbound-lookup';
import type { OutboundRules } from './outbound-rules';
import { clearLostDials, queueDialLookup } from './outbound-settle';
import { queuePostcallTx } from './postcall-queue';
import { persistProviderReceipts } from './provider-receipts';
import { runVoiceStatus } from './provider-status';
import { sweepVoiceData } from './retention';
import { runVoiceCallsSweep } from './sweep';
import { parsePlivoRecord } from './telephony/plivo-records';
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
  /** The phone company's records of calls out, and how it answers. */
  const plivo = { records: [] as Record<string, unknown>[], asked: [] as string[], status: 200, total: null as number | null, unfiltered: false, before: null as null | (() => Promise<void>) };
  const readPlivo = async (url: URL, init: RequestInit) => {
    expect(init.method).toBe('GET');
    plivo.asked.push(url.pathname);
    await plivo.before?.();
    const to = url.searchParams.get('to_number'), found = plivo.records.filter((r) => plivo.unfiltered || String(r.to_number).replace('+', '') === to);
    return Response.json({ meta: { total_count: plivo.total ?? found.length }, objects: found }, { status: plivo.status });
  };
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
    Object.assign(plivo, { records: [], asked: [], status: 200, total: null, unfiltered: false, before: null });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.startsWith('https://api.plivo.com/')) return readPlivo(new URL(url), init);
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
      const id = await request(), { callId } = await prepared(id), db = await fixtureOwnerPool().connect();
      try {
        // It dies while it writes the send record.
        await db.query('BEGIN');
        await db.query('LOCK TABLE outbound_intents IN SHARE MODE');
        const first = place(callId).then(() => 'done', () => 'died');
        await blocked(1);
        await q("SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        expect(await first).toBe('died');
      } finally { await db.query('ROLLBACK'); db.release(); }
      expect([await intents(), dials()]).toEqual([[], []]);
      expect(await of(id)).toMatchObject({ state: 'calling', attempts: 0 });
      await place(callId);
      await place(callId);
      expect(dials()).toHaveLength(1);
      expect(await of(id)).toMatchObject({ state: 'calling', attempts: 1 });
    });

    it('frozen for six seconds after the last check: it does not send any more', async () => {
      const id = await request(), { callId } = await prepared(id), real = Date.now;
      let frozen = 0;
      // From the last check on, every look at the clock is six seconds later than the one before.
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + (frozen && 6_000 * frozen++));
      await place(callId, async () => { frozen = 1; return null; });
      clock.mockRestore();
      expect(dials()).toEqual([]);
      expect(await calls()).toMatchObject([{ status: 'failed', reason: 'dial_refused' }]);
      expect(await waiting(id, 10 * MINUTE)).toMatchObject({ code: 'dial_refused', attempts: 0, failures: 1 });
      expect(lines.join()).toContain('dial_refused_too_late');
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

    it('a call that ended without its settling while LiveKit was asked is settled by the answer', async () => {
      let lose!: (e: Error) => void;
      livekit.dial = () => new Promise((_, reject) => { lose = reject; });
      const id = await request(), { callId } = await prepared(id), running = place(callId);
      await vi.waitFor(() => expect(dials()).toHaveLength(1), { timeout: 10_000 });
      await q("UPDATE voice_calls SET status = 'failed', end_reason = 'busy', ended_at = now(), ended_by = 'service' WHERE id = $1", [callId]);
      lose(new Error('socket closed'));
      await running;
      expect(await waiting(id, LADDER[0])).toMatchObject({ code: 'busy', attempts: 1 });
      expect(await intents()).toMatchObject([{ status: 'accepted' }]);
    });

    it('a second send while the phone may ring leaves the call and its room alone, whatever its send record says', async () => {
      livekit.dial = twirp(503, 'unavailable');
      const id = await request(), { callId } = await dialled(id);
      livekit.dial = null;
      const untouched = async () => {
        expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER, attempts: 1 });
        expect(await calls()).toMatchObject([{ status: 'dialing' }]);
        expect(sentTo('DeleteRoom')).toEqual([]);
        expect(dials()).toHaveLength(1);
      };
      // The key was freed, so the job really runs again: 'request_gone' is no proof that nobody was phoned. After it the record says 'failed'.
      await q("UPDATE outbound_intents SET idempotency_key = idempotency_key || ':old' WHERE account_id = $1", [a.accountId]);
      for (let i = 0; i < 2; i++) { await place(callId); await untouched(); }
      expect((await intents()).map((i) => i.status).sort()).toEqual(['failed', 'unknown']);
    });

    it('LiveKit refuses after the agent gave up: nobody was phoned, so the request waits for its next try', async () => {
      const ends: [string, (callId: string, token: string) => Promise<unknown>][] = [
        ['the agent', (_, token) => end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' })], ['the sweep', (callId) => swept(callId)]];
      for (const [n, [name, stop]] of ends.entries()) {
        let answer!: (r: Response) => void;
        livekit.dial = () => new Promise((resolve) => { answer = resolve; });
        const id = await request(), { callId, token } = await prepared(id), running = place(callId);
        await vi.waitFor(() => expect(dials()).toHaveLength(n + 1), { timeout: 10_000 });
        await stop(callId, token);
        expect(await of(id), name).toMatchObject({ state: 'unclear' });
        answer(await twirp(404, 'not_found')());
        await running;
        expect(await waiting(id, 10 * MINUTE), name).toMatchObject({ code: 'dial_refused', attempts: 0, failures: 1 });
        expect((await calls())[n], name).toMatchObject({ status: 'failed', reason: 'dial_refused' });
      }
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['released', 'released']);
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

    it('they phoned us since the start: they are not phoned during that talk', async () => {
      const id = await request(), { callId } = await prepared(id);
      await grantCall(a, { caller_number: `+${NUMBER}` });
      await place(callId);
      expect(dials()).toEqual([]);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ code: 'contact_busy', attempts: 0, failures: 0 });
    });

    it('a request that does not call any more is not dialled, also when it still points to the call and has the number', async () => {
      const id = await request(), { callId } = await prepared(id);
      await q("UPDATE voice_call_requests SET state = 'unclear' WHERE id = $1", [id]);
      await place(callId);
      expect(dials()).toEqual([]);
      expect(await calls()).toMatchObject([{ status: 'failed', reason: 'request_gone' }]);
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
      const insertCall = (contact: string | null, phone: string | null) => q(`INSERT INTO voice_calls(account_id, channel, direction, purpose, status, contact_id, remote_phone, livekit_call_id, max_call_seconds)
        VALUES($1, 'pstn', 'inbound', 'inbound', 'ringing', $2, $3, $4, 300)`, [a.accountId, contact, phone, `SCL_${randomUUID()}`]);
      const twin = await contact(a, '+91 0 90000 12345');
      const cases: [string, () => unknown][] = [
        ['on WhatsApp', () => q(`INSERT INTO whatsapp_calls(account_id, whatsapp_config_id, meta_call_id, direction, status, contact_id, started_at, last_event_at)
          VALUES($1, $2, $3, 'inbound', 'accepted', $4, now(), now())`, [a.accountId, config[0].id, randomUUID(), contactId])],
        ['in a call to us', () => insertCall(contactId, null)],
        ['under another contact', () => insertCall(twin, null)],
        ['as an unknown caller', () => insertCall(null, `910${NUMBER.slice(2)}`)],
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

    it('holds no money of the workspace while it waits for the number', async () => {
      const id = await request(), other = await request(), db = await fixtureOwnerPool().connect();
      const [{ id: old }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, purpose, status, ended_at, livekit_call_id, max_call_seconds)
        VALUES($1, 'pstn', 'outbound', 'service', 'failed', now(), $2, 300) RETURNING id::text`, [a.accountId, `out_${randomUUID()}`]);
      try {
        await db.query('BEGIN');
        await db.query("UPDATE voice_call_requests SET state = 'calling', call_id = $2, phone_number = $3 WHERE id = $1", [other, old, NUMBER]);
        const running = dial(id);
        await blocked(1);
        // A call that comes in now needs the wallet.
        expect(await q('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE NOWAIT', [a.accountId])).toHaveLength(1);
        await db.query('ROLLBACK');
        await running;
      } finally { await db.query('ROLLBACK'); db.release(); }
      expect(await of(id)).toMatchObject({ state: 'calling' });
      expect(await holds()).toEqual(['open']);
    });

    it('a contact that was merged at that moment: nothing happens, and the next run calls the one that stays', async () => {
      const id = await request(), keep = await contact(a, '+919000054321'), db = await fixtureOwnerPool().connect();
      let ran!: Promise<unknown>;
      try {
        await db.query('BEGIN');
        await db.query('SELECT 1 FROM contacts WHERE id = $1 FOR UPDATE', [contactId]);
        ran = dial(id).then(() => 'done', (error: Error) => error.message);
        await blocked(1);
        await db.query('UPDATE voice_call_requests SET contact_id = $2 WHERE id = $1', [id, keep]);
        await db.query('COMMIT');
      } finally { await db.query('ROLLBACK'); db.release(); }
      expect(await ran).toBe('voice dial contact moved');
      await nothing();
      expect(await of(id)).toMatchObject({ state: 'waiting', code: null });
      await dial(id);
      expect(await of(id)).toMatchObject({ state: 'calling', number: '919000054321' });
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

    it('also when the phone company confirmed the talk while the call was live, and its event is not here yet', async () => {
      // As provider-status.ts leaves it: the proof first, the event at a later look. The length may be missing.
      const event = (callId: string, kind: string) => q("INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at) VALUES($1, $2, 'plivo:x:ended', $3, 'provider', false, now())", [a.accountId, callId, kind]);
      for (const [n, seconds] of [30, null].entries()) {
        const id = await request(), { callId } = await dialled(id);
        await q('UPDATE voice_calls SET provider_confirmed_at = now(), provider_duration_seconds = $2 WHERE id = $1', [callId, seconds]);
        // A talk that the phone company broke off has a length, and an event that says 'failed'.
        if (seconds) await event(callId, 'failed');
        await swept(callId);
        expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
        expect(dials()).toHaveLength(n + 1);
      }
      // Its word that nobody answered is a step of the ladder.
      const id = await request(), { callId } = await dialled(id);
      await swept(callId);
      await q('UPDATE voice_calls SET provider_confirmed_at = now() WHERE id = $1', [callId]);
      await event(callId, 'not_answered');
      await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => callEndedTx(tx, a.accountId, callId), getWorkerPrisma());
      await waiting(id, LADDER[0]);
    });

    const remove = (callId: string) => deleteVoiceCall({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, callId);
    const over = async (id: string, phoned: number) => {
      await dueNow(id);
      await dial(id);
      expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'call_gone', number: null, ended: true });
      expect(dials()).toHaveLength(phoned);
    };
    it.each(['busy', 'dial_failed'])('also when a call that ended as %s, and was answered after all, is deleted', async (reason) => {
      const id = await request(), one = await dialled(id);
      await end(one.token, reason === 'busy' ? busy : { outcome: 'failed', ended_by: 'service', reason });
      // Calls that were never dialled do not stand for the one that is gone.
      await dueNow(id);
      const { callId } = await prepared(id);
      vi.stubEnv('VOICE_DIALING_PAUSED', '1');
      await place(callId);
      vi.stubEnv('VOICE_DIALING_PAUSED', '');
      await waiting(id, 5 * MINUTE);
      await say(one.token, [answered()]);
      await remove(one.callId);
      await over(id, 1);
    });

    it('also when that call is deleted between the start and the dial', async () => {
      const id = await request(), one = await dialled(id);
      await end(one.token, busy);
      await dueNow(id);
      const { callId } = await prepared(id);
      await remove(one.callId);
      await place(callId);
      expect(await calls()).toMatchObject([{ status: 'failed', reason: 'call_gone' }]);
      expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'call_gone' });
      expect(dials()).toHaveLength(1);
    });

    it('a refused dial that is deleted stops nothing: it proves that nobody was phoned', async () => {
      livekit.dial = twirp(404, 'not_found');
      const id = await request(), { callId } = await dialled(id);
      await remove(callId);
      livekit.dial = null;
      await dueNow(id);
      await dialled(id);
      expect(dials()).toHaveLength(2);
    });

    it('also when the retention took the events of the call, or its send record is gone', async () => {
      const month = { expires_at: new Date(Date.now() + 30 * 86_400_000) };
      const old = await request(month), one = await dialled(old);
      await end(one.token, busy);
      await say(one.token, [answered()]);
      await q('INSERT INTO voice_settings(account_id, retention_days) VALUES($1, 7) ON CONFLICT (account_id) DO UPDATE SET retention_days = 7', [a.accountId]);
      await age('voice_calls', one.callId, '8 days');
      await sweepVoiceData(a.accountId);
      expect(await q('SELECT 1 FROM voice_call_events WHERE call_id = $1', [one.callId])).toEqual([]);
      await over(old, 1);
      // A dial that failed does not stand for the one without a record: it was never counted.
      const id = await request(), failed = await dialled(id);
      await end(failed.token, { outcome: 'failed', ended_by: 'service', reason: 'dial_failed' });
      await dueNow(id);
      const two = await dialled(id);
      await end(two.token, busy);
      await q("DELETE FROM outbound_intents WHERE account_id = $1 AND idempotency_key LIKE '%' || $2", [a.accountId, two.callId]);
      await over(id, 3);
    });

    it('a dial that is still unclear when the retention takes its events never reads as "not dialled"', async () => {
      livekit.dial = twirp(503, 'unavailable');
      const id = await request({ expires_at: new Date(Date.now() + 30 * 86_400_000) }), { callId } = await dialled(id);
      await swept(callId);
      await q('INSERT INTO voice_settings(account_id, retention_days) VALUES($1, 7) ON CONFLICT (account_id) DO UPDATE SET retention_days = 7', [a.accountId]);
      await age('voice_calls', callId, '8 days');
      await sweepVoiceData(a.accountId);
      expect(await q('SELECT 1 FROM voice_call_events WHERE call_id = $1', [callId])).toEqual([]);
      livekit.dial = null;
      // Everything that reads the event: a job that runs again, the end of the call, and the clean-up.
      await place(callId);
      await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => callEndedTx(tx, a.accountId, callId), getWorkerPrisma());
      await clearLostDials(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'unclear', attempts: 1, number: NUMBER });
      expect(await intents()).toMatchObject([{ status: 'unknown' }]);
      await q("UPDATE outbound_intents SET status = 'accepted' WHERE account_id = $1", [a.accountId]);
      await clearLostDials(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'done', code: 'no_word' });
      expect(dials()).toHaveLength(1);
    });

    it.each([['not_answered', 'not_answered'], ['failed', 'not_answered'], ['not_answered', 'service_error']])('"%s, %s" with an answer time is refused, and the answer is kept', async (outcome, reason) => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, { outcome, ended_by: 'service', reason, answered_at_ms: Date.now() - 20_000, duration_seconds: 20 }, 422);
      expect(await calls()).toMatchObject([{ status: 'in_progress' }]);
      await age('voice_calls', callId, '1 hour');
      await runVoiceCallsSweep(a.accountId);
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

  it('an agent that never joins costs no money: the hold comes back as soon as the call is closed', async () => {
    const id = await request();
    for (let i = 1; i <= 2; i++) {
      await dueNow(id);
      await dial(id);
      await swept((await of(id)).call_id!);
      expect(await waiting(id, 2 * MINUTE)).toMatchObject({ code: 'no_word', attempts: 0, failures: i });
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(Array(i).fill('released'));
    }
    expect(await calls()).toMatchObject([{ status: 'failed', reason: 'no_word' }, { status: 'failed', reason: 'no_word' }]);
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

  describe('a contact that is only deleted', () => {
    const drop = () => q('DELETE FROM contacts WHERE id = $1', [contactId]);
    const busyNow = async (id: string, why: string) => { await dueNow(id); await dial(id); expect(await waiting(id, 2 * MINUTE), why).toMatchObject({ code: 'contact_busy', attempts: 0, failures: 0 }); };
    const later = (interval: string) => q('UPDATE outbound_intents SET created_at = created_at - $2::interval WHERE account_id = $1', [a.accountId, interval]);

    it.each(['rings', 'talks'])('while the phone %s: that number waits, however it is saved, and nobody else', async (state) => {
      const { token } = await dialled(await request());
      if (state === 'talks') await say(token, [answered()]);
      await drop();
      expect(await q('SELECT contact_id, remote_phone FROM voice_calls WHERE account_id = $1', [a.accountId])).toEqual([{ contact_id: null, remote_phone: NUMBER }]);
      for (const phone of [`+${NUMBER}`, '+91 0 90000 12345', `00${NUMBER}`]) await busyNow(await request({ contact_id: await contact(a, phone) }), phone);
      await dialled(await request({ contact_id: await contact(a, '+919000054321') }));
      expect(dials()).toHaveLength(2);
    });

    it.each(['+91 0 90000 12345', '0 90000 12345'])('its dial unclear, the call ended, and the contact saved as %s before: the number waits for 20 minutes, and as long as a person is asked', async (saved) => {
      livekit.dial = twirp(503, 'unavailable');
      const { token } = await dialled(await request());
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      await q('UPDATE contacts SET phone = $2 WHERE id = $1', [contactId, saved]);
      await drop();
      livekit.dial = null;
      const same = await request({ contact_id: await contact(a, `+${NUMBER}`) });
      await busyNow(same, 'at once');
      await later('21 minutes');
      await busyNow(same, 'a person is asked');
      await dialled(await request({ contact_id: await contact(a, '+919000054321') }));
      await q("UPDATE outbound_intents SET status = 'accepted' WHERE account_id = $1", [a.accountId]);
      await q("UPDATE outbound_intents SET created_at = now() - interval '19 minutes' WHERE account_id = $1", [a.accountId]);
      await busyNow(same, 'before the 20 minutes');
      await later('2 minutes');
      await dueNow(same);
      await dialled(same);
      expect(dials()).toHaveLength(3);
    });

    it.each(['', '+919000054321'])('the number that was dialled waits, also when the contact had "%s" by then', async (phone) => {
      await dialled(await request());
      await q('UPDATE contacts SET phone = $2 WHERE id = $1', [contactId, phone]);
      await drop();
      expect(await q('SELECT contact_id, remote_phone FROM voice_calls WHERE account_id = $1', [a.accountId])).toEqual([{ contact_id: null, remote_phone: NUMBER }]);
      await busyNow(await request({ contact_id: await contact(a, `+${NUMBER}`) }), 'the dialled one');
      await dialled(await request({ contact_id: await contact(a, '+919000054321') }));
      expect(dials()).toHaveLength(2);
    });

    it('what its call proves later closes the send record, so nobody is asked and the number is free; without proof it waits for a person or a record', async () => {
      const lost = async () => {
        livekit.dial = async () => { throw new Error('connection lost'); };
        const call = await dialled(await request());
        livekit.dial = null;
        await drop();
        contactId = await contact(a, `+${NUMBER}`);
        return call;
      };
      const first = await lost();
      await end(first.token, busy);
      expect(await intents()).toEqual([{ key: first.callId, status: 'accepted' }]);
      await later('21 minutes');
      const second = await lost();
      expect(dials()).toHaveLength(2);
      await end(second.token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      expect((await intents()).at(-1)).toEqual({ key: second.callId, status: 'unknown' });
      expect((await openJobs('voice.dial_lookup')).filter((job) => job.payload.callId === second.callId)).toHaveLength(1);
      await later('21 minutes');
      await busyNow(await request(), 'no proof yet');
      await q('UPDATE voice_calls SET provider_confirmed_at = now(), provider_duration_seconds = 30 WHERE id = $1', [second.callId]);
      await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => callEndedTx(tx, a.accountId, second.callId), getWorkerPrisma());
      expect((await intents()).at(-1)).toEqual({ key: second.callId, status: 'accepted' });
    });

    it('send records are found by the index on their key, and one with an odd key stops the dials instead of failing', async () => {
      const plan = (condition: string) => withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => {
        return JSON.stringify(await tx.$queryRawUnsafe(`EXPLAIN SELECT 1 FROM outbound_intents i WHERE i.account_id = '${a.accountId}' AND ${condition}`));
      }, getWorkerPrisma());
      // A workspace with many sends, so that the index of the workspace alone is not good enough.
      await q("INSERT INTO outbound_intents(account_id, idempotency_key, status) SELECT $1::uuid, $1 || ':message:' || n, 'accepted' FROM generate_series(1, 20000) n", [a.accountId]);
      await q('ANALYZE outbound_intents');
      expect(await plan(`starts_with(i.idempotency_key, '${a.accountId}:voice-dial:')`)).toMatch(/Index Cond: [^"]*idempotency_key ~?>=/);
      expect(await plan(`i.idempotency_key LIKE '${a.accountId}:voice-dial:%'`)).not.toMatch(/Index Cond: [^"]*idempotency_key ~?>=/);
      const source = readFileSync('src/lib/voice/outbound-settle.ts', 'utf8') + readFileSync('src/lib/voice/outbound-dial.ts', 'utf8');
      expect(source).not.toMatch(/idempotency_key LIKE/);

      const id = await request();
      await q("INSERT INTO outbound_intents(account_id, idempotency_key, status) VALUES($1, $2, 'unknown')", [a.accountId, `${a.accountId}:voice-dial:odd:key`]);
      await busyNow(id, 'an odd key');
    });

    it('without a number on the call nobody can tell whom it was to: the whole workspace waits, for 20 minutes', async () => {
      await dialled(await request());
      await drop();
      await q('UPDATE voice_calls SET remote_phone = NULL WHERE account_id = $1', [a.accountId]);
      const other = await request({ contact_id: await contact(a, '+919000054321') });
      await busyNow(other, 'at once');
      await later('21 minutes');
      await dueNow(other);
      await dialled(other);
      expect(dials()).toHaveLength(2);
    });

    it('while another request waits for its number: that one is not dialled either', async () => {
      const { token } = await dialled(await request()), twin = await request({ contact_id: await contact(a, '+91 0 90000 12345') }), db = await fixtureOwnerPool().connect();
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      try {
        await db.query('BEGIN');
        await db.query('DELETE FROM contacts WHERE id = $1', [contactId]);
        const second = dial(twin);
        await blocked(1);
        await db.query('COMMIT');
        await second;
      } finally { await db.query('ROLLBACK'); db.release(); }
      expect(await waiting(twin, 2 * MINUTE)).toMatchObject({ code: 'contact_busy' });
      expect(await calls()).toHaveLength(1);
      expect(dials()).toHaveLength(1);
    });
  });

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

    it('after LiveKit refused the dial: nobody was phoned, so nobody waits', async () => {
      livekit.dial = twirp(404, 'not_found');
      const id = await request(), { callId } = await dialled(id);
      await erase();
      await gone(id, callId);
      livekit.dial = null;
      await dialled(await request({ contact_id: await contact(a, `+${NUMBER}`) }));
      expect(dials()).toHaveLength(2);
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

    it.each(['0 90000 12345', '90000 12345'])('after a call whose contact was only deleted, and the person is saved anew as %s: the number on that call goes too', async (saved) => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, busy);
      await q('DELETE FROM contacts WHERE id = $1', [contactId]);
      expect(await q('SELECT remote_phone FROM voice_calls WHERE id = $1', [callId])).toEqual([{ remote_phone: NUMBER }]);
      // The realtime copies of a contact that was only deleted go by age (data-retention.ts).
      await q('DELETE FROM outbox_events WHERE account_id = $1', [a.accountId]);
      // Other people: the same last ten digits in another country, and a whole number of ten digits abroad.
      for (const abroad of [`+1${NUMBER.slice(2)}`, `+${NUMBER.slice(2)}`]) {
        contactId = await contact(a, abroad);
        await erase();
        expect(await calls()).toHaveLength(1);
      }
      contactId = await contact(a, saved);
      await erase();
      await gone(id, callId);
    });

    it('while the phone rings and the contact has another number by now: the dialled one goes too', async () => {
      const id = await request(), { callId } = await dialled(id);
      await q("UPDATE contacts SET phone = '+919000054321' WHERE id = $1", [contactId]);
      await erase();
      await gone(id, callId);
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
    it('a workspace with many due requests does not take the places of another', async () => {
      await q("INSERT INTO voice_call_requests(account_id, contact_id, line_id, purpose, next_at) SELECT $1, $2, $3, 'service', now() - interval '1 hour' FROM generate_series(1, 120)", [a.accountId, contactId, a.lineId]);
      const theirs = await request({ account_id: b.accountId, contact_id: await contact(b, '+919000033333'), line_id: b.lineId, created_by: null });
      expect(await tick()).toBe(100);
      expect(await q("SELECT payload ->> 'requestId' AS id FROM jobs WHERE tenant_id = $1 AND type = 'voice.dial'", [b.accountId])).toEqual([{ id: theirs }]);
      expect(await openJobs('voice.dial')).toHaveLength(99);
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

  describe("the phone company's record (voice.dial_lookup)", () => {
    const seconds = (n: number) => new Date(Date.now() + n * 1000);
    const plivoTime = (at: Date) => at.toISOString().slice(0, 19).replace('T', ' ');
    /** A call out as Plivo lists it. Not answered, unless it has a length. */
    const record = (change: Record<string, unknown> = {}, length = 0, start = seconds(0)) => {
      const row = { call_uuid: `dialtest-${randomUUID()}`, call_direction: 'outbound', from_number: a.number, to_number: NUMBER, initiation_time: plivoTime(start),
        answer_time: length ? plivoTime(start) : null, end_time: plivoTime(new Date(start.getTime() + (length || 1) * 1000)), call_duration: length, hangup_cause_code: length ? 4000 : 3010, hangup_source: 'Callee', ...change };
      plivo.records.push(row);
      return row;
    };
    const pushed = (row: ReturnType<typeof record>) => persistProviderReceipts('webhook', [parsePlivoRecord(row)!]);
    const lookup = (callId: string, look = 1) => runVoiceDialLookup(a.accountId, callId, look);
    /** The voice.status jobs that wait, one after another. */
    const reports = async () => {
      for (;;) {
        const [job] = await q<{ id: string; payload: Record<string, unknown> }>("UPDATE jobs SET status = 'done' WHERE id = (SELECT id FROM jobs WHERE type = 'voice.status' AND status = 'pending' AND lane_key LIKE 'voice:dialtest-%' ORDER BY created_at, id LIMIT 1) RETURNING id::text, payload");
        if (!job) return;
        await runVoiceStatus(job.payload);
      }
    };
    const receipts = () => q<{ source: string; outcome: string; call_id: string | null; line_number: string | null; caller_number: string | null }>(
      "SELECT source, outcome, call_id::text, line_number, caller_number FROM voice_webhook_receipts WHERE call_uuid LIKE 'dialtest-%' ORDER BY source, received_at");
    const proof = async (callId: string) => (await q<{ confirmed: boolean; length: number | null }>('SELECT provider_confirmed_at IS NOT NULL AS confirmed, provider_duration_seconds AS length FROM voice_calls WHERE id = $1', [callId]))[0];
    /** The person's phone rang, and our service cannot say how it ended. */
    const unclear = async (id: string) => {
      const call = await dialled(id);
      await end(call.token, { outcome: 'failed', ended_by: 'service', reason: 'service_error' });
      expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
      return call;
    };
    /** Nothing was decided: no link, no proof, and the number stays taken. */
    const undecided = async (id: string, callId: string) => {
      await reports();
      expect((await receipts()).filter((r) => r.call_id !== null)).toEqual([]);
      expect(await proof(callId)).toMatchObject({ confirmed: false });
      expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
    };

    beforeEach(async () => {
      vi.stubEnv('PLIVO_AUTH_ID', 'MATESTTESTTESTTEST00');
      vi.stubEnv('PLIVO_AUTH_TOKEN', 'test-plivo-token-0000');
      // Plivo's times are whole seconds: a line made a moment ago would be younger than its call.
      await q("UPDATE voice_lines SET created_at = created_at - interval '1 hour' WHERE account_id = ANY($1::uuid[])", [accounts()]);
    });
    afterEach(async () => { await q("DELETE FROM jobs WHERE type = 'voice.status' AND lane_key LIKE 'voice:dialtest-%'"); });

    it('is looked for after every dial that is not confirmed, once per end, and never for a call that was not dialled', async () => {
      const never = await request(), { callId: notDialled, token } = await prepared(never);
      await end(token, { outcome: 'failed', ended_by: 'service', reason: 'dial_failed' });
      expect(await openJobs('voice.dial_lookup')).toEqual([]);
      await q('DELETE FROM voice_call_requests WHERE id = $1', [never]);
      for (const change of [talked(), busy, { outcome: 'failed', ended_by: 'service', reason: 'dial_failed' }, { outcome: 'failed', ended_by: 'service', reason: 'service_error' }]) {
        const { callId, token: agent } = await dialled(await request());
        await end(agent, change);
        const own = async () => (await openJobs('voice.dial_lookup')).filter((job) => job.payload.callId === callId);
        const [job] = await own();
        expect(job.payload).toEqual({ callId, look: 1 });
        // Again: an unclear request is settled anew by a person's click and by the clean-up.
        await withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => { await callEndedTx(tx, a.accountId, callId); await queueDialLookup(tx, a.accountId, callId, 1); }, getWorkerPrisma());
        expect(await own()).toHaveLength(1);
        await q('DELETE FROM voice_call_requests WHERE call_id = $1', [callId]);
        // The wish of the call before stays in its send record: the next one is about nobody that waits.
        await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
      }
      expect(await lookup(notDialled)).toBeUndefined();
      expect(plivo.asked).toEqual([]);
    });

    it('looks 3, 10, 30 and 55 minutes after the end, also when Plivo is down, and not after 150 minutes', async () => {
      const id = await request(), { callId } = await unclear(id);
      plivo.status = 503;
      // An outage does not fill the lane: only the last look is tried again by the queue.
      for (let look = 1; look <= 3; look++) await lookup(callId, look);
      expect(lines.filter((line) => line.includes('"code":"unavailable"'))).toHaveLength(3);
      await expect(lookup(callId, 4)).rejects.toThrow('voice dial lookup: unavailable');
      const jobs = await q<{ look: number; after: number; max: number }>(`SELECT (j.payload->>'look')::int AS look, round(extract(epoch FROM j.run_at - c.ended_at) / 60)::int AS after, j.max_attempts::int AS max
        FROM jobs j JOIN voice_calls c ON c.id = $2 WHERE j.tenant_id = $1 AND j.type = 'voice.dial_lookup' ORDER BY 1`, [a.accountId, callId]);
      expect(jobs).toEqual([3, 10, 30, 55].map((after, i) => ({ look: i + 1, after, max: 5 })));
      await undecided(id, callId);
      const asked = plivo.asked.length;
      await age('voice_calls', callId, '151 minutes');
      await lookup(callId);
      expect(plivo.asked).toHaveLength(asked);
      for (const bad of [0, 5, 1.5, '1', undefined]) await expect(runVoiceDialLookup(a.accountId, callId, bad)).rejects.toThrow('Invalid voice.dial_lookup payload');
    });

    it('no record says nothing: the dial stays with a person, the number stays taken, and nobody is phoned', async () => {
      const id = await request();
      livekit.dial = async () => { throw new Error('connection lost'); };
      const { callId } = await dialled(id);
      await swept(callId);
      for (let look = 1; look <= 4; look++) await lookup(callId, look);
      await undecided(id, callId);
      await age('voice_calls', callId, '4 hours');
      await clearLostDials(a.accountId);
      expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
      expect(await intents()).toEqual([{ key: callId, status: 'unknown' }]);
      expect(dials()).toHaveLength(1);
    });

    it('an answered record ends an unclear request as talked and closes the question to a person', async () => {
      const id = await request();
      livekit.dial = async () => { throw new Error('connection lost'); };
      const { callId } = await dialled(id);
      await swept(callId);
      record({}, 30);
      await lookup(callId);
      expect(await of(id)).toMatchObject({ state: 'unclear' });
      await reports();
      expect(await of(id)).toMatchObject({ state: 'done', code: 'talked', number: null });
      expect(await proof(callId)).toEqual({ confirmed: true, length: 30 });
      expect((await calls())[0]).toMatchObject({ status: 'completed', reason: 'provider_ended' });
      expect(await intents()).toEqual([{ key: callId, status: 'accepted' }]);
      expect(await receipts()).toEqual([{ source: 'record', outcome: 'matched', call_id: callId, line_number: a.number, caller_number: null }]);
    });

    it('a record without an answer puts an unclear request on the ladder, and never ends it as talked', async () => {
      const id = await request();
      const { callId } = await dialled(id);
      await swept(callId);
      record();
      await lookup(callId);
      await reports();
      expect(await waiting(id, LADDER[0])).toMatchObject({ code: 'provider_not_answered', attempts: 1 });
      expect(await proof(callId)).toEqual({ confirmed: true, length: 0 });
      expect((await calls())[0]).toMatchObject({ status: 'failed' });
      // And the next try is a real one: the proof is no answer.
      await dueNow(id);
      await dialled(id);
      expect(dials()).toHaveLength(2);
    });

    it('a wrong "busy" is corrected: who answered is not phoned again', async () => {
      for (const change of [{}, { hangup_cause_code: 4590, call_duration: 0 }]) {
        const id = await request(), { callId, token } = await dialled(id), before = dials().length;
        await end(token, busy);
        await waiting(id, LADDER[0]);
        record(change, 25);
        await lookup(callId);
        await reports();
        expect(await proof(callId)).toMatchObject({ confirmed: true });
        expect((await receipts()).at(-1)).toMatchObject({ outcome: 'disagrees', call_id: callId });
        await dueNow(id);
        await dial(id);
        expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
        expect(dials()).toHaveLength(before);
        plivo.records.length = 0;
      }
    });

    it('a talk is confirmed and charged once, whatever runs again', async () => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, talked());
      await settleWallet(a.accountId);
      expect(await holds()).toEqual(['open']);
      await pushed(record({}, 20, seconds(-20)));
      await q("UPDATE voice_call_events SET occurred_at = now() - interval '21 seconds' WHERE call_id = $1 AND event_key = 'app:dial_sent'", [callId]);
      for (let look = 1; look <= 3; look++) { await lookup(callId, look); await reports(); await settleWallet(a.accountId); }
      expect(await holds()).toEqual(['charged']);
      expect(await q("SELECT seconds::int, amount_paise::int AS paise FROM voice_wallet_ledger WHERE account_id = $1 AND kind = 'call'", [a.accountId])).toEqual([{ seconds: 20, paise: -200 }]);
      expect(await q("SELECT 1 FROM voice_call_events WHERE call_id = $1 AND source = 'provider'", [callId])).toHaveLength(1);
      expect((await receipts()).map((r) => [r.source, r.outcome, r.call_id])).toEqual([['record', 'matched', callId], ['webhook', 'matched', callId]]);
    });

    it('finds the number in both spellings, of the line and of the person', async () => {
      const zero = (number: string) => `910${number.slice(2)}`;
      for (const [line, shown, to] of [[a.number, zero(a.number), zero(NUMBER)], [zero(a.number), a.number, NUMBER], [zero(a.number), zero(a.number), `+${NUMBER}`]]) {
        const id = await request(), { callId } = await dialled(id);
        await q('UPDATE voice_lines SET phone_number = $2 WHERE id = $1', [a.lineId, line]);
        await swept(callId);
        // Plivo's filter compares the text without its plus.
        record({ from_number: shown, to_number: to }, 30);
        await lookup(callId);
        await reports();
        expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
        expect((await receipts()).at(-1)).toMatchObject({ outcome: 'matched', line_number: line });
        await q('UPDATE voice_lines SET phone_number = $2 WHERE id = $1', [a.lineId, a.number]);
        plivo.records.length = 0;
      }
    });

    it('decides nothing when it is not sure which record is this call\'s', async () => {
      const id = await request(), { callId } = await unclear(id);
      const cases: [string, () => void][] = [
        ['two fit', () => { record({}, 30); record(); }],
        ['two fit after a failover', () => { record({ from_number: '918047000001' }, 30); record({ from_number: '918047000002' }); }],
        ['too early', () => { record({}, 5, seconds(-20)); }],
        ['too late', () => { record({}, 5, seconds(90)); }],
        ['the line of another workspace', () => { record({ from_number: b.number }, 30); }],
        ['no caller id', () => { record({ from_number: 'anonymous' }, 30); }],
        ['one that cannot be read', () => { record({}, 30); record({ end_time: 'soon' }); }],
        ['more than one page', () => { record({}, 30); plivo.total = 21; }],
      ];
      for (const [name, prepare] of cases) {
        Object.assign(plivo, { records: [], total: null });
        prepare();
        // The last look takes the record of a failover too.
        for (const look of [1, 4]) await lookup(callId, look);
        await undecided(id, callId).catch((error: Error) => { throw new Error(`${name}: ${error.message}`); });
      }
      // Plivo passed over our filter: nothing says whom these calls were to.
      Object.assign(plivo, { records: [], total: null, unfiltered: true });
      record({ to_number: '919000054321' }, 30);
      await lookup(callId);
      await expect(lookup(callId, 4)).rejects.toThrow('voice dial lookup: bad_reply');
      await undecided(id, callId);
    });

    it('takes the record of a carrier failover only when none shows our line, and none that is another call\'s', async () => {
      const id = await request(), { callId } = await unclear(id);
      const other = record({ from_number: '918047000001' }, 30);
      await persistProviderReceipts('record', [parsePlivoRecord(other)!]);
      await reports();
      await q('UPDATE voice_webhook_receipts SET call_id = gen_random_uuid() WHERE call_uuid = $1', [other.call_uuid]);
      await lookup(callId, 3);
      expect(await proof(callId)).toMatchObject({ confirmed: false });
      expect(await of(id)).toMatchObject({ state: 'unclear' });
      record({ from_number: '918047000002' });
      // Until 30 minutes after the end it can be the failover of another workspace, whose record came first: ours would then make two.
      for (const look of [1, 2]) await lookup(callId, look);
      await reports();
      expect((await receipts()).filter((r) => r.call_id === callId)).toEqual([]);
      expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
      await lookup(callId, 3);
      await reports();
      expect(await waiting(id, LADDER[0])).toMatchObject({ attempts: 1 });
      expect((await receipts()).filter((r) => r.call_id === callId)).toMatchObject([{ line_number: a.number, outcome: 'matched' }]);
    });

    it('takes a failover at the first look when it is the talk our agent had, and not one of another length', async () => {
      const id = await request(), { callId, token } = await dialled(id);
      await end(token, talked());
      await q("UPDATE voice_call_events SET occurred_at = now() - interval '21 seconds' WHERE call_id = $1 AND event_key = 'app:dial_sent'", [callId]);
      record({ from_number: '918047000001' }, 10, seconds(-10));
      await lookup(callId);
      expect(await receipts()).toEqual([]);
      plivo.records.length = 0;
      record({ from_number: '918047000001' }, 20, seconds(-20));
      await lookup(callId);
      await reports();
      expect(await proof(callId)).toEqual({ confirmed: true, length: 20 });
    });

    it('a pushed report of a call out changes nothing until it is proven whose it is, before the look or after it', async () => {
      const id = await request(), { callId } = await unclear(id), row = record({}, 30);
      await pushed(row);
      await reports();
      expect(await receipts()).toMatchObject([{ source: 'webhook', outcome: 'outbound', call_id: null, caller_number: null }]);
      await undecided(id, callId);
      await lookup(callId);
      await reports();
      expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
      expect((await receipts()).map((r) => [r.source, r.outcome, r.call_id])).toEqual([['record', 'disagrees', callId], ['webhook', 'disagrees', callId]]);

      const second = await request(), next = await unclear(second), later = record({}, 30, seconds(1));
      plivo.records.shift();
      await lookup(next.callId);
      await pushed(later);
      await reports();
      expect((await receipts()).filter((r) => r.call_id === next.callId).map((r) => [r.source, r.outcome, r.line_number])).toEqual([['record', 'disagrees', a.number], ['webhook', 'disagrees', a.number]]);
      expect(await q("SELECT 1 FROM voice_call_events WHERE call_id = $1 AND source = 'provider'", [next.callId])).toHaveLength(1);
    });

    it('the report of a call that came in from the same person at that moment proves nothing about our dial', async () => {
      const id = await request(), { callId } = await unclear(id);
      const cameIn = record({ call_direction: 'inbound', from_number: NUMBER, to_number: a.number });
      await persistProviderReceipts('record', [parsePlivoRecord(cameIn)!]);
      await undecided(id, callId);
      expect(await receipts()).toMatchObject([{ outcome: 'unseen', call_id: null }]);
      expect(await intents()).toMatchObject([{ key: callId, status: 'accepted' }]);
    });

    it('a second look leaves a link that waits for its report alone', async () => {
      const id = await request(), { callId } = await unclear(id), row = record({}, 30);
      await lookup(callId);
      const waits = () => q('SELECT looks::int, outcome, (SELECT count(*)::int FROM jobs WHERE lane_key = $2) AS jobs FROM voice_webhook_receipts WHERE call_uuid = $1', [row.call_uuid, `voice:${row.call_uuid}`]);
      await q('UPDATE voice_webhook_receipts SET looks = 3 WHERE call_uuid = $1', [row.call_uuid]);
      const before = await waits();
      expect(before).toMatchObject([{ looks: 3, outcome: 'waiting' }]);
      await lookup(callId, 2);
      expect(await waits()).toEqual(before);
    });

    it('a report of a call out takes no link from a report of a call that came in', async () => {
      const id = await request(), { callId } = await unclear(id), row = record({}, 30);
      await persistProviderReceipts('record', [parsePlivoRecord({ ...row, call_direction: 'inbound', from_number: NUMBER, to_number: a.number })!]);
      await q("UPDATE voice_webhook_receipts SET call_id = $2, outcome = 'matched', processed_at = now(), caller_number = NULL WHERE call_uuid = $1", [row.call_uuid, callId]);
      await pushed(row);
      await reports();
      expect(await receipts()).toMatchObject([{ source: 'record', outcome: 'matched' }, { source: 'webhook', outcome: 'outbound', call_id: null }]);
      expect(await proof(callId)).toMatchObject({ confirmed: false });
      expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
    });

    it('its proof waits for an erasure that has the contact, instead of a deadlock with it', async () => {
      const id = await request(), { callId } = await dialled(id);
      await swept(callId);
      record({}, 30);
      await lookup(callId);
      const erasure = await fixtureOwnerPool().connect();
      try {
        await erasure.query('BEGIN');
        await erasure.query('SELECT 1 FROM contacts WHERE id = $1 FOR UPDATE', [contactId]);
        const proved = reports();
        await blocked(1);
        await erasure.query('SELECT 1 FROM voice_calls WHERE id = $1 FOR UPDATE', [callId]);
        await erasure.query('COMMIT');
        await proved;
      } finally { erasure.release(); }
      expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
    });

    it('a report that is being ended as "a call out" at the moment of the link is still applied', async () => {
      const id = await request(), { callId } = await unclear(id), row = record({}, 30);
      await persistProviderReceipts('record', [parsePlivoRecord(row)!]);
      const [receipt] = await q<{ id: string }>('SELECT id::text FROM voice_webhook_receipts WHERE call_uuid = $1', [row.call_uuid]);
      const linking = await fixtureOwnerPool().connect();
      try {
        await linking.query('BEGIN');
        await linking.query('UPDATE voice_webhook_receipts SET call_id = $2, line_number = $3, looks = 1 WHERE id = $1', [receipt.id, callId, a.number]);
        const old = runVoiceStatus({ receiptId: receipt.id, look: 0 });
        await new Promise((resolve) => setTimeout(resolve, 500));
        await linking.query('COMMIT');
        await old;
      } finally { linking.release(); }
      await runVoiceStatus({ receiptId: receipt.id, look: 1 });
      expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
      expect(await receipts()).toMatchObject([{ outcome: 'disagrees' }]);
    });

    it('ends quietly when the call, the request or the contact is gone, and keeps no number of an erased person', async () => {
      const deleted = await request(), first = await unclear(deleted);
      record({}, 30);
      await deleteVoiceCall({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, first.callId);
      await lookup(first.callId);
      expect(plivo.asked).toEqual([]);
      await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
      await q('DELETE FROM voice_call_requests WHERE id = $1', [deleted]);

      const erased = await request(), { callId } = await unclear(erased);
      // Erased between the question and the answer, and at the same moment as the look.
      plivo.before = async () => { plivo.before = null; await runContactErasure(a.accountId, { contactId, requestedBy: a.users.owner.userId }, randomUUID()); };
      await lookup(callId);
      expect(await receipts()).toEqual([]);
      for (let round = 0; round < 6; round++) {
        await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
        contactId = await contact(a, `+${NUMBER}`);
        plivo.records.length = 0;
        const next = await unclear(await request());
        record({}, 30);
        const erase = () => runContactErasure(a.accountId, { contactId, requestedBy: a.users.owner.userId }, randomUUID());
        await Promise.all(round % 2 ? [erase(), lookup(next.callId)] : [lookup(next.callId), erase()]);
        await reports();
        expect(await calls()).toEqual([]);
      }
      expect(await q("SELECT 1 FROM voice_webhook_receipts r WHERE call_uuid LIKE 'dialtest-%' AND r::text LIKE $1", [`%${NUMBER.slice(2)}%`])).toEqual([]);
      expect(await q("SELECT 1 FROM jobs j WHERE j.type IN ('voice.status', 'voice.dial_lookup') AND j::text LIKE $1", [`%${NUMBER.slice(2)}%`])).toEqual([]);
    });

    it('a contact that is only deleted: the call still gets its proof, by the number kept on it', async () => {
      const id = await request(), { callId } = await unclear(id);
      await q('DELETE FROM contacts WHERE id = $1', [contactId]);
      record({}, 30);
      await lookup(callId);
      await reports();
      expect(await proof(callId)).toEqual({ confirmed: true, length: 30 });
    });

    it('two looks, the late end, the sweep, the clean-up and a person\'s click at the same moment leave one clear result, and nobody who answered is phoned', async () => {
      for (let round = 0; round < 8; round++) {
        const answer = round % 2 === 0, id = await request(), before = dials().length;
        livekit.dial = async () => { throw new Error('connection lost'); };
        const { callId, token } = await dialled(id);
        await swept(callId);
        // The list lets a person decide 20 minutes after the dial.
        await q("UPDATE outbound_intents SET created_at = created_at - interval '21 minutes' WHERE account_id = $1 AND idempotency_key LIKE $2", [a.accountId, `%:${callId}`]);
        const [{ id: item }] = await q<{ id: string }>('SELECT id::text FROM outbound_intents WHERE account_id = $1 AND idempotency_key LIKE $2', [a.accountId, `%:${callId}`]);
        record({}, answer ? 30 : 0);
        const click = () => resolveNeedsReview({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, item, 'send_again').catch(() => null);
        const work: (() => Promise<unknown>)[] = [() => lookup(callId).then(reports), () => lookup(callId, 2).then(reports), click, () => runVoiceCallsSweep(a.accountId), () => clearLostDials(a.accountId),
          () => postVoice('finish', finish({ outcome: 'failed', ended_by: 'service', reason: 'service_error' }), token)];
        await Promise.all([...work.slice(round % work.length), ...work.slice(0, round % work.length)].map((run) => run()));
        await reports();
        expect(await proof(callId)).toMatchObject({ confirmed: true });
        expect((await receipts()).filter((r) => r.call_id === callId)).toHaveLength(1);
        expect(['done', 'waiting']).toContain((await of(id)).state);
        await dueNow(id);
        await dial(id);
        if (answer) expect(await of(id)).toMatchObject({ state: 'done', code: 'talked' });
        expect(dials()).toHaveLength(before + 1);
        // The next round begins with nobody waiting.
        await q("UPDATE voice_calls SET status = 'failed', ended_at = now() WHERE account_id = $1 AND ended_at IS NULL", [a.accountId]);
        await q('DELETE FROM voice_call_requests WHERE id = $1', [id]);
        await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
        plivo.records.length = 0;
      }
    });

    it('ten busy dials of one line in a row are shown to staff, once a day', async () => {
      const items = () => q<{ detail: object }>("SELECT detail FROM billing_reconciliation_items WHERE account_id = $1 AND kind = 'line_provider_mismatch'", [a.accountId]);
      const one = async (change: object) => {
        const id = await request(), { callId, token } = await dialled(id);
        await end(token, change);
        await lookup(callId);
        await q('DELETE FROM voice_call_requests WHERE id = $1', [id]);
        await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
      };
      for (let i = 0; i < 9; i++) await one(busy);
      await one({ ...NOBODY, reason: 'not_answered' });
      for (let i = 0; i < 9; i++) await one(busy);
      expect(await items()).toEqual([]);
      await one(busy);
      await one(busy);
      expect(await items()).toEqual([{ detail: { reason: 'busy', workspace_id: a.accountId, busy_line_id: a.lineId } }]);
    });

    it('the words of an answering machine are not read for a summary', async () => {
      vi.stubEnv('VOICE_CAPTURE_ENABLED', 'true');
      for (const [reason, read] of [['voicemail', 0], ['caller_hung_up', 1]] as const) {
        const { callId, token } = await dialled(await request());
        await end(token, { ...talked(), reason });
        await q('UPDATE voice_calls SET provider_confirmed_at = now() WHERE id = $1', [callId]);
        await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => queuePostcallTx(tx, a.accountId, callId), getWorkerPrisma());
        expect((await openJobs('voice.postcall')).filter((job) => job.payload.callId === callId)).toHaveLength(read);
        await q('DELETE FROM voice_call_requests WHERE account_id = $1', [a.accountId]);
        await q('DELETE FROM outbound_intents WHERE account_id = $1', [a.accountId]);
      }
    });
  });
});
