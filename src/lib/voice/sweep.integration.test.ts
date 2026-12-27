// ca1-d: the stuck-call sweep on PostgreSQL, through the real worker role: the three times, 'unknown' and never 'missed',
// the slot, a late finish, the switch, two workspaces, and a sweep that meets a finish.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { applyVoiceEvent } from './apply-event';
import { endCallTokens, issueInboundToken, lockCall, lockCallAndToken, resolveToken, voiceSecretHash } from './call-tokens';
import { resetVoiceSchedulesForTests, runVoiceCallsSweep, scheduleVoiceSweeps } from './sweep';

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const inTenant = <T>(t: TenantFixture, fn: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: t.accountId, role: 'owner' }, fn, getWorkerPrisma());

describe.skipIf(!fixtureDatabaseUrls())('stuck AI calls on PostgreSQL (ca1-d)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const accounts = () => [a.accountId, b.accountId];
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voicesweep' })); }, 60_000);
  beforeEach(() => { resetVoiceSchedulesForTests(); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM voice_calls WHERE account_id=ANY($1::uuid[])', [accounts()]);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts()]);
  });
  afterAll(async () => {
    if (a) await cleanupTenants(accounts());
    await closeFixture();
    await disconnectDatabases();
  });

  /** A call whose last word (its start, or its answer for in_progress) is `age` seconds old. */
  const call = async (t: TenantFixture, status: 'ringing' | 'dialing' | 'in_progress', age: number, channel = 'pstn') => (await q<{ id: string }>(
    `INSERT INTO voice_calls(account_id,channel,direction,purpose,status,livekit_call_id,max_call_seconds,started_at,last_event_at,answered_at)
     VALUES($1,$2,CASE WHEN $3::text='dialing' THEN 'outbound' ELSE 'inbound' END,CASE WHEN $3::text='dialing' THEN 'service' ELSE 'inbound' END,$3::text,$4,300,now()-make_interval(secs=>$5),now()-make_interval(secs=>$5),
       CASE WHEN $3::text='in_progress' THEN now()-make_interval(secs=>$5) END) RETURNING id::text AS id`, [t.accountId, channel, status, randomUUID(), age]))[0].id;
  const statusOf = async (id: string) => (await q<{ status: string }>('SELECT status FROM voice_calls WHERE id=$1', [id]))[0].status;
  const grant = async (t: TenantFixture, callId: string) => (await inTenant(t, (tx) => issueInboundToken(tx,
    { callId, agentId: null, instanceId: randomBytes(16).toString('base64url'), attempt: 1, maxCallSeconds: 300 }))).token;
  const slot = async (callId: string) => (await q<{ slot_until: Date | null }>('SELECT slot_until FROM voice_call_tokens WHERE call_id=$1', [callId]))[0].slot_until;
  const jobs = (t: TenantFixture) => q<Job>("SELECT * FROM jobs WHERE tenant_id=$1 AND type='voice.calls_sweep'", [t.accountId]);
  const listed = async () => (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM crm_accounts_for_voice_sweep()`).map((r) => r.account_id);

  it('closes each kind of call after its own time, browser tests included, as unknown and only once, but as failed when its phone was never dialled', async () => {
    const late = [await call(a, 'ringing', 95), await call(a, 'dialing', 185), await call(a, 'in_progress', 605), await call(a, 'ringing', 95, 'web_test')];
    const live = [[await call(a, 'ringing', 80), 'ringing'], [await call(a, 'dialing', 170), 'dialing'], [await call(a, 'in_progress', 590), 'in_progress']];
    expect(await listed()).toContain(a.accountId);
    expect(await runVoiceCallsSweep(a.accountId)).toBe(4);
    for (const id of late) {
      expect((await q('SELECT status, ended_by, end_reason, ended_at IS NOT NULL AS ended FROM voice_calls WHERE id=$1', [id]))[0])
        .toEqual({ ...(id === late[1] ? { status: 'failed', ended_by: 'service' } : { status: 'unknown', ended_by: 'sweep' }), end_reason: 'no_word', ended: true });
      const events = await q<{ event_key: string }>('SELECT event_key, kind, source, applied FROM voice_call_events WHERE call_id=$1', [id]);
      expect(events).toMatchObject([{ kind: 'sweep_timeout', source: 'sweep', applied: true }]);
      expect(events[0].event_key).toMatch(/^sweep:timeout:\d+$/);
    }
    for (const [id, status] of live) expect(await statusOf(id)).toBe(status);
    expect(await runVoiceCallsSweep(a.accountId)).toBe(0);
    expect(await listed()).not.toContain(a.accountId);
  });

  it('frees the slot and leaves the token valid, so a late finish still settles the call', async () => {
    const id = await call(a, 'in_progress', 700), token = await grant(a, id);
    expect(await slot(id)).not.toBeNull();
    await runVoiceCallsSweep(a.accountId);
    expect(await slot(id)).toBeNull();
    const ref = (await resolveToken(voiceSecretHash(token)))!;
    await inTenant(a, async (tx) => {
      const held = await lockCallAndToken(tx, ref, 'finish');
      if (!held.ok) throw new Error(held.code);
      const at = new Date();
      const applied = await applyVoiceEvent(tx, held.call, { type: 'ended', at, by: 'caller', reason: 'caller_hung_up', answeredAt: null, durationSeconds: 120 },
        { key: 'svc:finish', source: 'service', now: at });
      expect(applied.transition).toMatchObject({ settled: true });
    });
    expect(await statusOf(id)).toBe('completed');
  });

  it('queues one job per workspace and minute, and runs with voice switched off', async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    vi.stubEnv('AI_ENABLED', '');
    const id = await call(a, 'ringing', 95);
    await call(b, 'ringing', 5);
    const now = Date.now();
    await scheduleVoiceSweeps(now);
    resetVoiceSchedulesForTests(); // a second worker in the same minute
    await scheduleVoiceSweeps(now);
    const [job, ...more] = await jobs(a);
    expect(more).toEqual([]);
    expect(job).toMatchObject({ payload: {}, max_attempts: 2 });
    expect(await jobs(b)).toEqual([]);
    await handleJob(job);
    expect(await statusOf(id)).toBe('unknown');
  });

  it('touches no other workspace, and one that fails does not stop the next', async () => {
    const mine = await call(a, 'ringing', 95), theirs = await call(b, 'ringing', 95);
    await scheduleVoiceSweeps();
    await q(`CREATE FUNCTION test_voice_sweep_broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.account_id = '${a.accountId}' THEN RAISE EXCEPTION 'broken'; END IF; RETURN NEW; END $$`);
    try {
      await q('CREATE TRIGGER test_voice_sweep_broken BEFORE UPDATE ON voice_calls FOR EACH ROW EXECUTE FUNCTION test_voice_sweep_broken()');
      await expect(handleJob((await jobs(a))[0])).rejects.toThrow();
      await handleJob((await jobs(b))[0]);
    } finally {
      await q('DROP FUNCTION test_voice_sweep_broken() CASCADE');
    }
    // Nothing half done: no event without its status.
    expect(await statusOf(mine)).toBe('ringing');
    expect(await q('SELECT 1 FROM voice_call_events WHERE call_id=$1', [mine])).toEqual([]);
    expect(await statusOf(theirs)).toBe('unknown');
    expect(await runVoiceCallsSweep(a.accountId)).toBe(1);
  });

  it('leaves a call to the finish that holds it, and a finish that comes second waits for the sweep', async () => {
    const id = await call(a, 'in_progress', 700);
    await grant(a, id);
    const finish = (held?: () => Promise<void>) => inTenant(a, async (tx) => {
      const locked = (await lockCall(tx, id))!;
      await held?.();
      const at = new Date();
      const { call: after } = await applyVoiceEvent(tx, locked, { type: 'ended', at, by: 'agent', reason: 'done', answeredAt: null, durationSeconds: 60 }, { key: 'svc:finish', source: 'service', now: at });
      await endCallTokens(tx, id);
      return after.status;
    });
    expect(await finish(async () => { expect(await runVoiceCallsSweep(a.accountId)).toBe(0); })).toBe('completed');
    expect(await runVoiceCallsSweep(a.accountId)).toBe(0);

    // At the same moment, whoever is first: the call ends as completed, without a deadlock.
    const other = await call(a, 'in_progress', 700);
    await grant(a, other);
    await Promise.all([runVoiceCallsSweep(a.accountId), inTenant(a, async (tx) => {
      const locked = (await lockCall(tx, other))!, at = new Date();
      await applyVoiceEvent(tx, locked, { type: 'ended', at, by: 'agent', reason: 'done', answeredAt: null, durationSeconds: 60 }, { key: 'svc:finish', source: 'service', now: at });
      await endCallTokens(tx, other);
    })]);
    expect(await statusOf(other)).toBe('completed');
    expect(await slot(other)).toBeNull();
  });
});
