// ca1-e browser test calls on PostgreSQL (design 3.8), through the real worker role and ca1-b's real claim and finish
// routes. LiveKit is a fake that records what it was asked: nothing leaves this machine.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ claim: false, end: false }));
vi.mock('@/lib/voice/call-tokens', async (original) => {
  const real = await original<typeof import('@/lib/voice/call-tokens')>();
  return {
    ...real,
    createClaim: (...args: Parameters<typeof real.createClaim>) => {
      if (fault.claim) throw new Error('claim could not be stored');
      return real.createClaim(...args);
    },
    endCallTokens: (...args: Parameters<typeof real.endCallTokens>) => {
      if (fault.end) throw new Error('tokens could not be ended');
      return real.endCallTokens(...args);
    },
  };
});

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, type FixtureRole } from '@/test/tenancy/fixtures';
import { finish, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import type { LivekitConfig } from './livekit';
import { endTestCall, startTestCall, TEST_CALLS_PER_DAY, TestCallError, type TestCallDeps, type TestCallMember } from './test-call';

const config: LivekitConfig = { url: 'wss://bodhinox-test.livekit.cloud', apiKey: 'APItestkey0000', apiSecret: 'test-only-livekit-secret-0123456789abcdefghij', agentName: 'bodhinox-voice' };
const BROWSER_TOKEN = 'browser.jwt.for-one-room';

/** LiveKit, played by the test. */
function fakeLivekit(change: { create?: () => Promise<void>; close?: () => Promise<boolean> } = {}) {
  const created: { room: string; claim: string }[] = [], closed: string[] = [], tokens: string[] = [];
  const deps: TestCallDeps = {
    config,
    livekit: {
      createTestRoom: async (_config, input) => { created.push(input); await change.create?.(); },
      browserToken: async (_config, room) => { tokens.push(room); return BROWSER_TOKEN; },
      closeTestRoom: async (_config, room) => { closed.push(room); return change.close ? change.close() : true; },
    },
  };
  return { deps, created, closed, tokens };
}

const member = (t: VoiceTenant, role: FixtureRole = 'agent'): TestCallMember => ({ accountId: t.accountId, userId: t.users[role].userId, role });
const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(() => null, (thrown: unknown) => thrown);
  if (!(error instanceof TestCallError)) throw new Error(`expected a TestCallError, got ${String(error)}`);
  return { code: error.code, status: error.status, callId: error.callId };
};
const testCalls = (t: VoiceTenant) => q<{
  id: string; channel: string; direction: string; purpose: string; status: string; agent_id: string | null; line_id: string | null; contact_id: string | null;
  remote_phone: string | null; livekit_call_id: string; language: string | null; max_call_seconds: number; started_by: string | null; ended_by: string | null;
  end_reason: string | null; answered_at: Date | null; ended_at: Date | null;
}>('SELECT * FROM voice_calls WHERE account_id = $1 ORDER BY created_at', [t.accountId]);
const callRow = async (id: string) => (await q<{ status: string; ended_by: string | null; end_reason: string | null; ended_at: Date | null }>(
  'SELECT status, ended_by, end_reason, ended_at FROM voice_calls WHERE id = $1', [id]))[0];
const events = (callId: string) => q<{ event_key: string; kind: string; source: string; code: string | null; applied: boolean }>(
  'SELECT event_key, kind, source, code, applied FROM voice_call_events WHERE call_id = $1 ORDER BY created_at, event_key', [callId]);
const tokenRows = (callId: string) => q<{ claimed: boolean; finished: boolean; revoked: boolean; has_claim: boolean; slot: boolean }>(
  `SELECT claimed_at IS NOT NULL AS claimed, finished_at IS NOT NULL AS finished, revoked_at IS NOT NULL AS revoked, claim_hash IS NOT NULL AS has_claim,
     slot_until IS NOT NULL AS slot FROM voice_call_tokens WHERE call_id = $1 ORDER BY issue_no`, [callId]);
const redeem = (claim: string) => postVoice('claim', { claim, service_version: 'test-1' });
const everything = async (t: VoiceTenant) => JSON.stringify([
  await q('SELECT * FROM voice_calls WHERE account_id = $1', [t.accountId]), await q('SELECT * FROM voice_call_events WHERE account_id = $1', [t.accountId]),
  await q('SELECT * FROM voice_call_tokens WHERE account_id = $1', [t.accountId]),
]);

describe.skipIf(!fixtureDatabaseUrls())('browser test calls on PostgreSQL (ca1-e)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  const lines: string[] = [];

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicetest' });
    a = await setUpVoice(pair.a);
    b = await setUpVoice(pair.b);
  }, 120_000);
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true',
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    // Nothing may reach LiveKit, Plivo or Sarvam.
    vi.stubGlobal('fetch', async () => { throw new Error('network disabled in this test'); });
    fault.claim = fault.end = false;
    lines.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
    // A test may have removed the settings row; resetVoice() only updates it.
    await q('INSERT INTO voice_settings(account_id, enabled, consent_confirmed_at) SELECT id, true, now() FROM unnest($1::uuid[]) AS id ON CONFLICT (account_id) DO NOTHING', [[a.accountId, b.accountId]]);
    await resetVoice([a, b]);
    await q("UPDATE voice_agent_profiles SET language = 'en-IN', max_call_seconds = NULL WHERE account_id = ANY($1::uuid[])", [[a.accountId, b.accountId]]);
    await q('UPDATE voice_settings SET default_max_call_seconds = 300 WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  describe('start', () => {
    it('stores the call, its first event and its claim together, and the reply holds a token but never the claim', async () => {
      await q("UPDATE voice_agent_profiles SET language = 'te-IN' WHERE account_id = $1", [a.accountId]);
      const livekit = fakeLivekit();
      const started = await startTestCall(member(a), a.agentId, livekit.deps);

      const [call, ...more] = await testCalls(a);
      expect(more).toEqual([]);
      expect(call).toMatchObject({
        id: started.call_id, channel: 'web_test', direction: 'inbound', purpose: 'inbound', status: 'ringing', agent_id: a.agentId, line_id: null,
        contact_id: null, remote_phone: null, started_by: a.users.agent.userId, max_call_seconds: 300, answered_at: null, ended_at: null,
        // The row has the profile's language, as a phone call's does.
        language: 'te-IN',
      });
      // The LiveKit id is app_ plus a random UUID, and it is the room name.
      expect(call.livekit_call_id).toMatch(/^app_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(livekit.created).toEqual([{ room: call.livekit_call_id, claim: expect.stringMatching(/^bvc_[A-Za-z0-9_-]{43}$/) }]);
      expect(livekit.tokens).toEqual([call.livekit_call_id]);
      expect(await events(call.id)).toEqual([{ event_key: 'app:arrived', kind: 'arrived', source: 'app', code: null, applied: true }]);
      expect(await tokenRows(call.id)).toEqual([{ claimed: false, finished: false, revoked: false, has_claim: true, slot: false }]);

      expect(started).toEqual({ call_id: call.id, url: config.url, token: BROWSER_TOKEN, expires_in: 120, max_call_seconds: 300 });
      const { claim } = livekit.created[0];
      expect(JSON.stringify(started)).not.toContain(claim);
      // Only a hash is stored.
      expect(await everything(a)).not.toContain(claim);
      // No request to LiveKit happened inside the transaction: the room is closed by nobody on a good start.
      expect(livekit.closed).toEqual([]);
    });

    it('the claim it dispatched is accepted by ca1-b once, and the call is then a normal call', async () => {
      const livekit = fakeLivekit();
      const started = await startTestCall(member(a), a.agentId, livekit.deps);
      const reply = await redeem(livekit.created[0].claim);
      expect(reply).toMatchObject({ status: 200, body: { token: expect.stringMatching(/^bvt_/), channel: 'web_test', direction: 'inbound', max_call_seconds: 300 } });
      expect(await redeem(livekit.created[0].claim)).toMatchObject({ status: 409, body: { error: 'claim_used' } });
      expect((await postVoice('finish', finish(), reply.body.token)).status).toBe(200);
      expect((await callRow(started.call_id)).ended_at).toBeInstanceOf(Date);
    });

    it('takes the smaller of the agent\'s longest call and 5 minutes', async () => {
      for (const [profile, workspace, expected] of [[120, 300, 120], [900, 300, 300], [null, 600, 300], [null, 180, 180]] as const) {
        await q('DELETE FROM voice_calls WHERE account_id = $1', [a.accountId]);
        await q('UPDATE voice_agent_profiles SET max_call_seconds = $2 WHERE account_id = $1', [a.accountId, profile]);
        await q('UPDATE voice_settings SET default_max_call_seconds = $2 WHERE account_id = $1', [a.accountId, workspace]);
        expect((await startTestCall(member(a), a.agentId, fakeLivekit().deps)).max_call_seconds).toBe(expected);
        expect((await testCalls(a))[0].max_call_seconds).toBe(expected);
      }
    });

    it('saves the call and the claim together or not at all', async () => {
      fault.claim = true;
      const livekit = fakeLivekit();
      await expect(startTestCall(member(a), a.agentId, livekit.deps)).rejects.toThrow('claim could not be stored');
      expect(await testCalls(a)).toEqual([]);
      expect(await q('SELECT 1 FROM voice_call_events WHERE account_id = $1', [a.accountId])).toEqual([]);
      expect(await q('SELECT 1 FROM voice_call_tokens WHERE account_id = $1', [a.accountId])).toEqual([]);
      // LiveKit is asked only after the commit, so it was never asked.
      expect(livekit.created).toEqual([]);
      expect(livekit.tokens).toEqual([]);
    });

    it('the app role can write neither the call, nor its event, nor its claim', async () => {
      const started = await startTestCall(member(a), a.agentId, fakeLivekit().deps);
      const asApp = (sql: (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => Promise<unknown>) => withTenant({ ...a.users.owner.context }, sql);
      await expect(asApp((tx) => tx.$executeRaw`INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id, max_call_seconds)
        VALUES(${a.accountId}::uuid, 'web_test', 'inbound', 'ringing', ${`app_${randomUUID()}`}, 300)`)).rejects.toThrow();
      await expect(asApp((tx) => tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
        VALUES(${a.accountId}::uuid, ${started.call_id}::uuid, 'app:end_requested', 'end_requested', 'app', false, now())`)).rejects.toThrow();
      await expect(asApp((tx) => tx.$executeRaw`INSERT INTO voice_call_tokens(account_id, call_id, actions, claim_hash, claim_expires_at)
        VALUES(${a.accountId}::uuid, ${started.call_id}::uuid, ARRAY['finish'], ${'a'.repeat(64)}, now() + interval '60 seconds')`)).rejects.toThrow();
      await expect(asApp((tx) => tx.$executeRaw`UPDATE voice_calls SET status = 'missed', ended_at = now() WHERE id = ${started.call_id}::uuid`)).rejects.toThrow();
      await expect(asApp((tx) => tx.$queryRaw`SELECT 1 FROM voice_call_tokens`)).rejects.toThrow();
      expect((await testCalls(a)).map((call) => call.status)).toEqual(['ringing']);
    });

    it('a failed dispatch closes the call and its claim, closes the room and is never tried again', async () => {
      const livekit = fakeLivekit({ create: async () => { throw Object.assign(new Error('livekit timeout'), { code: 'timeout' }); } });
      expect(await refusal(startTestCall(member(a), a.agentId, livekit.deps))).toMatchObject({ code: 'dispatch_failed', status: 502 });
      const [call] = await testCalls(a);
      expect(call).toMatchObject({ status: 'failed', end_reason: 'dispatch_failed', answered_at: null, ended_at: expect.any(Date) });
      expect(await events(call.id)).toEqual([
        { event_key: 'app:arrived', kind: 'arrived', source: 'app', code: null, applied: true },
        { event_key: 'app:dispatch_failed', kind: 'dispatch_failed', source: 'app', code: 'dispatch_failed', applied: true },
      ]);
      expect(await tokenRows(call.id)).toEqual([{ claimed: false, finished: true, revoked: false, has_claim: true, slot: false }]);
      // The first request may have worked: a late agent gets call_closed, and the room is closed if possible.
      expect(livekit.created).toHaveLength(1);
      expect(await redeem(livekit.created[0].claim)).toMatchObject({ status: 409, body: { error: 'call_closed' } });
      expect(livekit.closed).toEqual([call.livekit_call_id]);
      // The failed test no longer blocks the member.
      await expect(startTestCall(member(a), a.agentId, fakeLivekit().deps)).resolves.toMatchObject({ expires_in: 120 });
    });

    it('a failed dispatch that cannot be stored still closes the room, and leaves the call to the sweep', async () => {
      fault.end = true;
      const livekit = fakeLivekit({ create: async () => { throw new Error('refused'); } });
      expect((await refusal(startTestCall(member(a), a.agentId, livekit.deps))).code).toBe('dispatch_failed');
      const [call] = await testCalls(a);
      expect(livekit.closed).toEqual([call.livekit_call_id]);
      // All of the second write or none of it.
      expect(call).toMatchObject({ status: 'ringing', ended_at: null });
      expect((await events(call.id)).map((event) => event.kind)).toEqual(['arrived']);
      expect(lines.join()).not.toContain(call.livekit_call_id);
    });

    it('a room that cannot be closed after a failed dispatch still answers dispatch_failed', async () => {
      const livekit = fakeLivekit({ create: async () => { throw new Error('refused'); }, close: async () => false });
      expect((await refusal(startTestCall(member(a), a.agentId, livekit.deps))).code).toBe('dispatch_failed');
      expect((await testCalls(a))[0].status).toBe('failed');
    });

    it('answers not_configured and stores nothing while a LiveKit setting is missing', async () => {
      expect(await refusal(startTestCall(member(a), a.agentId, { config: null }))).toMatchObject({ code: 'not_configured', status: 503 });
      // The real settings of this process: none.
      for (const name of ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'VOICE_LIVEKIT_AGENT_NAME']) vi.stubEnv(name, '');
      expect((await refusal(startTestCall(member(a), a.agentId))).code).toBe('not_configured');
      expect(await testCalls(a)).toEqual([]);
    });

    it.each(['false', '0', 'off', 'OFF'])('AI_ENABLED=%s stores nothing and asks LiveKit nothing', async (value) => {
      vi.stubEnv('AI_ENABLED', value);
      const livekit = fakeLivekit();
      expect(await refusal(startTestCall(member(a), a.agentId, livekit.deps))).toMatchObject({ code: 'ai_off', status: 409 });
      expect(await testCalls(a)).toEqual([]);
      expect(livekit.created).toEqual([]);
    });

    it.each([
      ['voice off for the workspace', 'line_off', (t: VoiceTenant) => q('UPDATE voice_settings SET enabled = false WHERE account_id = $1', [t.accountId])],
      ['no voice settings at all', 'line_off', (t: VoiceTenant) => q('DELETE FROM voice_settings WHERE account_id = $1', [t.accountId])],
      ['the agent\'s voice off', 'no_agent', (t: VoiceTenant) => q('UPDATE voice_agent_profiles SET enabled = false WHERE account_id = $1', [t.accountId])],
      ['the agent itself off', 'no_agent', (t: VoiceTenant) => q('UPDATE ai_agents SET enabled = false WHERE id = $1', [t.agentId])],
      ['a plan without voice', 'plan_off', (t: VoiceTenant) => q("UPDATE account_entitlement_overrides SET features = '{}' WHERE account_id = $1", [t.accountId])],
      ['a suspended workspace', 'workspace_suspended', (t: VoiceTenant) => q(`INSERT INTO account_lifecycle(account_id, status, suspended_at, suspend_reason)
        VALUES($1, 'admin_suspended', now(), 'test')`, [t.accountId])],
    ] as const)('refuses with %s: 409 %s, no row, no room', async (_name, code, cause) => {
      await cause(a);
      const livekit = fakeLivekit();
      expect(await refusal(startTestCall(member(a), a.agentId, livekit.deps))).toMatchObject({ code, status: 409 });
      expect(await testCalls(a)).toEqual([]);
      expect(await q('SELECT 1 FROM voice_call_tokens WHERE account_id = $1', [a.accountId])).toEqual([]);
      expect(livekit.created).toEqual([]);
    });

    it('an agent of another workspace, or one that does not exist, is no_agent and stores nothing anywhere', async () => {
      for (const agentId of [b.agentId, randomUUID()]) {
        const livekit = fakeLivekit();
        expect((await refusal(startTestCall(member(a), agentId, livekit.deps))).code).toBe('no_agent');
        expect(livekit.created).toEqual([]);
      }
      expect(await testCalls(a)).toEqual([]);
      expect(await testCalls(b)).toEqual([]);
    });
  });

  describe('limits', () => {
    it('one open test per member: the second gets 409 test_running with the id of the first', async () => {
      const first = await startTestCall(member(a), a.agentId, fakeLivekit().deps);
      const livekit = fakeLivekit();
      expect(await refusal(startTestCall(member(a), a.agentId, livekit.deps))).toEqual({ code: 'test_running', status: 409, callId: first.call_id });
      expect(livekit.created).toEqual([]);
      expect(await testCalls(a)).toHaveLength(1);
      // Another member of the same workspace, and another workspace, are not held up.
      await expect(startTestCall(member(a, 'admin'), a.agentId, fakeLivekit().deps)).resolves.toBeTruthy();
      await expect(startTestCall(member(b), b.agentId, fakeLivekit().deps)).resolves.toBeTruthy();
    });

    it('two starts at the same moment: one 201, one 409, one row, one room', async () => {
      const livekit = fakeLivekit();
      const both = await Promise.allSettled([startTestCall(member(a), a.agentId, livekit.deps), startTestCall(member(a), a.agentId, livekit.deps)]);
      expect(both.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const lost = both.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toBeInstanceOf(TestCallError);
      expect(lost.reason).toMatchObject({ code: 'test_running', status: 409 });
      const rows = await testCalls(a);
      expect(rows).toHaveLength(1);
      expect(lost.reason.callId).toBe(rows[0].id);
      expect(livekit.created).toHaveLength(1);
      expect(await q('SELECT 1 FROM voice_call_tokens WHERE account_id = $1', [a.accountId])).toHaveLength(1);
    });

    it('five starts of five tabs at once still make one test', async () => {
      const livekit = fakeLivekit();
      const all = await Promise.allSettled(Array.from({ length: 5 }, () => startTestCall(member(a), a.agentId, livekit.deps)));
      expect(all.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(await testCalls(a)).toHaveLength(1);
    });

    it(`${TEST_CALLS_PER_DAY} a day per workspace, counted from its rows; another workspace is not counted`, async () => {
      const old = (t: VoiceTenant, n: number, age: string) => q(`INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id, max_call_seconds, started_at, ended_at, started_by)
        SELECT $1::uuid, 'web_test', 'inbound', 'missed', 'app_' || gen_random_uuid(), 300, now() - $3::interval, now() - $3::interval, $4::uuid FROM generate_series(1, $2::int)`,
        [t.accountId, n, age, t.users.owner.userId]);
      await old(a, TEST_CALLS_PER_DAY - 1, '1 hour');
      await old(a, 40, '25 hours');
      await old(b, TEST_CALLS_PER_DAY + 5, '1 hour');
      // Phone calls are not tests.
      await q(`INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id, max_call_seconds, ended_at)
        SELECT $1::uuid, 'pstn', 'inbound', 'missed', 'SCL_' || gen_random_uuid(), 300, now() FROM generate_series(1, 10)`, [a.accountId]);
      const last = await startTestCall(member(a), a.agentId, fakeLivekit().deps);
      await endTestCall(member(a), last.call_id, fakeLivekit().deps);
      const livekit = fakeLivekit();
      expect(await refusal(startTestCall(member(a), a.agentId, livekit.deps))).toMatchObject({ code: 'test_limit', status: 429 });
      expect(await refusal(startTestCall(member(a, 'owner'), a.agentId, livekit.deps))).toMatchObject({ code: 'test_limit' });
      expect(livekit.created).toEqual([]);
      expect(await refusal(startTestCall(member(b), b.agentId, fakeLivekit().deps))).toMatchObject({ code: 'test_limit' });
    });
  });

  describe('end', () => {
    it('before the claim is used: the call is missed, cancelled by staff, its claim is dead and the room is closed', async () => {
      const livekit = fakeLivekit();
      const started = await startTestCall(member(a), a.agentId, livekit.deps);
      expect(await endTestCall(member(a), started.call_id, livekit.deps)).toEqual({ ended: true });
      expect(await callRow(started.call_id)).toMatchObject({ status: 'missed', ended_by: 'staff', end_reason: 'test_cancelled', ended_at: expect.any(Date) });
      expect((await events(started.call_id)).at(-1)).toEqual({ event_key: 'app:test_cancelled', kind: 'ended', source: 'app', code: 'test_cancelled', applied: true });
      expect(await tokenRows(started.call_id)).toEqual([{ claimed: false, finished: true, revoked: false, has_claim: true, slot: false }]);
      expect(await redeem(livekit.created[0].claim)).toMatchObject({ status: 409, body: { error: 'call_closed' } });
      expect(livekit.closed).toEqual([(await testCalls(a))[0].livekit_call_id]);
    });

    it('after the claim is used: only end_requested is stored, the member can start again at once, and a late finish settles it', async () => {
      const livekit = fakeLivekit();
      const started = await startTestCall(member(a), a.agentId, livekit.deps);
      const grant = await redeem(livekit.created[0].claim);
      expect(grant.status).toBe(200);
      // While it runs it blocks a second test.
      expect((await refusal(startTestCall(member(a), a.agentId, fakeLivekit().deps))).code).toBe('test_running');

      await endTestCall(member(a), started.call_id, livekit.deps);
      expect(await callRow(started.call_id)).toMatchObject({ status: 'ringing', ended_at: null, ended_by: null });
      expect((await events(started.call_id)).at(-1)).toEqual({ event_key: 'app:end_requested', kind: 'end_requested', source: 'app', code: null, applied: false });
      // The token still works: the result comes from the voice service.
      expect(await tokenRows(started.call_id)).toEqual([{ claimed: true, finished: false, revoked: false, has_claim: true, slot: true }]);
      expect(livekit.closed).toHaveLength(1);

      // A second press changes nothing and stores no second event.
      await endTestCall(member(a), started.call_id, livekit.deps);
      expect((await events(started.call_id)).filter((event) => event.kind === 'end_requested')).toHaveLength(1);

      const next = await startTestCall(member(a), a.agentId, fakeLivekit().deps);
      expect(next.call_id).not.toBe(started.call_id);

      expect((await postVoice('finish', finish({ outcome: 'ended', ended_by: 'service', reason: 'service_error' }), grant.body.token)).status).toBe(200);
      const settled = await callRow(started.call_id);
      expect(['completed', 'missed', 'failed']).toContain(settled.status);
      expect(settled.ended_at).toBeInstanceOf(Date);
    });

    it('an answered test that was ended is not open either', async () => {
      const livekit = fakeLivekit();
      const started = await startTestCall(member(a), a.agentId, livekit.deps);
      await redeem(livekit.created[0].claim);
      await q("UPDATE voice_calls SET status = 'in_progress', answered_at = now() WHERE id = $1", [started.call_id]);
      expect((await refusal(startTestCall(member(a), a.agentId, fakeLivekit().deps))).callId).toBe(started.call_id);
      await endTestCall(member(a), started.call_id, livekit.deps);
      expect((await callRow(started.call_id)).status).toBe('in_progress');
      await expect(startTestCall(member(a), a.agentId, fakeLivekit().deps)).resolves.toBeTruthy();
    });

    it('end and claim at the same moment: either the claim won and the end was noted, or the call is closed. Never both', async () => {
      for (let round = 0; round < 8; round++) {
        await q('DELETE FROM voice_calls WHERE account_id = $1', [a.accountId]);
        const livekit = fakeLivekit();
        const started = await startTestCall(member(a), a.agentId, livekit.deps);
        const [ended, claimed] = await Promise.all([endTestCall(member(a), started.call_id, livekit.deps), redeem(livekit.created[0].claim)]);
        expect(ended).toEqual({ ended: true });
        const call = await callRow(started.call_id), [token] = await tokenRows(started.call_id);
        const kinds = (await events(started.call_id)).map((event) => event.event_key);
        if (claimed.status === 200) {
          expect(call.status).toBe('ringing');
          expect(token).toMatchObject({ claimed: true, finished: false });
          expect(kinds).toContain('app:end_requested');
          expect(kinds).not.toContain('app:test_cancelled');
        } else {
          expect(claimed).toMatchObject({ status: 409, body: { error: 'call_closed' } });
          expect(call).toMatchObject({ status: 'missed', end_reason: 'test_cancelled' });
          expect(token).toMatchObject({ claimed: false, finished: true, slot: false });
          expect(kinds).not.toContain('app:end_requested');
        }
        // In both cases the member can start again at once.
        await expect(startTestCall(member(a), a.agentId, fakeLivekit().deps)).resolves.toBeTruthy();
      }
    });

    it('a call that has ended answers 200 and nothing changes', async () => {
      const livekit = fakeLivekit();
      const started = await startTestCall(member(a), a.agentId, livekit.deps);
      await endTestCall(member(a), started.call_id, livekit.deps);
      const before = await everything(a);
      expect(livekit.closed).toHaveLength(1);
      expect(await endTestCall(member(a), started.call_id, livekit.deps)).toEqual({ ended: true });
      expect(await everything(a)).toBe(before);
      // LiveKit is not asked again for a call that is over.
      expect(livekit.closed).toHaveLength(1);
    });

    it('a room that LiveKit could not close still answers 200', async () => {
      const livekit = fakeLivekit({ close: async () => false });
      const started = await startTestCall(member(a), a.agentId, livekit.deps);
      expect(await endTestCall(member(a), started.call_id, livekit.deps)).toEqual({ ended: true });
      expect((await callRow(started.call_id)).status).toBe('missed');
    });

    it('ends in the database also while LiveKit is not configured', async () => {
      const started = await startTestCall(member(a), a.agentId, fakeLivekit().deps);
      expect(await endTestCall(member(a), started.call_id, { config: null })).toEqual({ ended: true });
      expect((await callRow(started.call_id)).status).toBe('missed');
    });

    it('only the starter or an admin may end it; for anybody else it does not exist', async () => {
      const livekit = fakeLivekit();
      const started = await startTestCall(member(a, 'owner'), a.agentId, livekit.deps);
      const before = await everything(a);
      // Another member of the same workspace, a member of another workspace with the id, and its owner.
      for (const other of [member(a, 'agent'), member(a, 'viewer'), member(b, 'agent'), member(b, 'owner')]) {
        expect(await refusal(endTestCall(other, started.call_id, livekit.deps))).toMatchObject({ code: 'not_found', status: 404 });
      }
      expect(await refusal(endTestCall(member(a), randomUUID(), livekit.deps))).toMatchObject({ code: 'not_found' });
      expect(await everything(a)).toBe(before);
      expect(livekit.closed).toEqual([]);
      // An admin may.
      await endTestCall(member(a, 'admin'), started.call_id, livekit.deps);
      expect((await callRow(started.call_id)).status).toBe('missed');
    });

    it('never ends a phone call and never touches its room, also for an admin', async () => {
      const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, line_id, agent_id, livekit_call_id, max_call_seconds, started_by)
        VALUES($1, 'pstn', 'inbound', 'ringing', $2, $3, $4, 300, $5) RETURNING id::text`, [a.accountId, a.lineId, a.agentId, `SCL_${randomUUID()}`, a.users.owner.userId]);
      const before = await everything(a);
      const livekit = fakeLivekit();
      expect((await refusal(endTestCall(member(a, 'owner'), id, livekit.deps))).code).toBe('not_found');
      expect(await everything(a)).toBe(before);
      expect(livekit.closed).toEqual([]);
    });
  });

  it('logs neither a claim, a room name, a token nor an id, on any path', async () => {
    const good = fakeLivekit();
    const started = await startTestCall(member(a), a.agentId, good.deps);
    await endTestCall(member(a), started.call_id, fakeLivekit({ close: async () => false }).deps);
    const bad = fakeLivekit({ create: async () => { throw Object.assign(new Error('x'), { code: 'refused' }); }, close: async () => false });
    await refusal(startTestCall(member(a), a.agentId, bad.deps));
    const logged = lines.join('\n');
    // A failed dispatch and a room that stayed open are noted, with a step and a code only.
    expect(logged).toContain('dispatch');
    expect(logged).toContain('room_not_closed');
    for (const secret of [...good.created, ...bad.created].flatMap((sent) => [sent.claim, sent.room])) expect(logged).not.toContain(secret);
    for (const value of [BROWSER_TOKEN, started.call_id, a.accountId, a.agentId, a.users.agent.userId, config.apiSecret, config.apiKey, 'bvc_', 'app_']) expect(logged).not.toContain(value);
  });

  it('runs inside the tenant of the session: nothing it reads or writes belongs to another workspace', async () => {
    const mine = await startTestCall(member(a), a.agentId, fakeLivekit().deps);
    const theirs = await startTestCall(member(b), b.agentId, fakeLivekit().deps);
    const seen = await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM voice_calls`, getWorkerPrisma());
    expect(seen.map((row) => row.id)).toEqual([mine.call_id]);
    expect((await testCalls(b)).map((row) => row.id)).toEqual([theirs.call_id]);
  });
});
