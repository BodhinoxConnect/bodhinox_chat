// v2.0-a ringing sweep on PostgreSQL: the lister, the sweep itself (missed, SDP gone, one alert per target,
// idempotent), scheduling only while the switch is on, and the lister's grants.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { CALLS_SWEEP_JOB, resetCallSweepScheduleForTests, runCallsSweep, scheduleCallSweeps } from './sweep';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let cfgA: string, cfgB: string;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const call = async (account: string, cfg: string, metaId: string, status: string, ageSeconds: number, sdp: string | null = 'v=0') =>
  (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,started_at,last_event_at,sdp_offer,accepted_at)
    VALUES($1,$2,$3,'inbound',$4,now() - make_interval(secs => $5),now() - make_interval(secs => $5),$6,CASE WHEN $4='accepted' THEN now() - make_interval(secs => $5) END) RETURNING id`,
  [account, cfg, metaId, status, ageSeconds, sdp])).id as string;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp call sweep on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Sweep test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, agentA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Sweep A',$2),($3,'Sweep B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [A, ownerA, agentA, B, ownerB]);
    const number = async (account: string, user: string, p: string) => (await one(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
       VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`, [account, user, p, `8${p}`, encrypt('test-only-token'), encrypt('test-only-verify')])).id;
    cfgA = await number(A, ownerA, `61${seed}`);
    cfgB = await number(B, ownerB, `62${seed}`);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  afterEach(() => { delete process.env.WHATSAPP_CALLING_ENABLED; resetCallSweepScheduleForTests(); });

  it('closes only ringing calls older than 90 seconds, once, with one alert per target', async () => {
    const stale = await call(A, cfgA, `wacid.s1.${seed}`, 'ringing', 200);
    const fresh = await call(A, cfgA, `wacid.s2.${seed}`, 'ringing', 30);
    const accepted = await call(A, cfgA, `wacid.s3.${seed}`, 'accepted', 300);
    await call(B, cfgB, `wacid.s4.${seed}`, 'ringing', 10);

    const listed = (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_accounts_for_call_sweep()`).map((r) => r.account_id);
    expect(listed).toContain(A);
    expect(listed).not.toContain(B);

    expect(await runCallsSweep(A)).toBe(1);
    expect(await one('SELECT status, ended_by, sdp_offer, ended_at IS NOT NULL AS ended FROM whatsapp_calls WHERE id=$1', [stale]))
      .toEqual({ status: 'missed', ended_by: 'sweep', sdp_offer: null, ended: true });
    expect((await one('SELECT status, sdp_offer FROM whatsapp_calls WHERE id=$1', [fresh]))).toEqual({ status: 'ringing', sdp_offer: 'v=0' });
    expect((await one('SELECT status FROM whatsapp_calls WHERE id=$1', [accepted])).status).toBe('accepted');
    const alerts = await all("SELECT user_id::text AS user_id FROM notifications WHERE account_id=$1 AND type='missed_call' AND dedupe_key=$2 ORDER BY 1", [A, `call:${stale}:missed`]);
    expect(alerts.map((r) => r.user_id)).toEqual([ownerA, agentA].sort());

    expect(await runCallsSweep(A)).toBe(0);
    expect((await one("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND type='missed_call'", [A])).n).toBe(2);
  });

  it('closes an accepted call whose end never arrived as unknown after 4 hours, without an alert', async () => {
    const lost = await call(A, cfgA, `wacid.s6.${seed}`, 'accepted', 5 * 3600);
    const live = await call(A, cfgA, `wacid.s7.${seed}`, 'accepted', 3 * 3600);
    const listed = (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_accounts_for_call_sweep()`).map((r) => r.account_id);
    expect(listed).toContain(A);
    const missedBefore = (await one("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND type='missed_call'", [A])).n;
    expect(await runCallsSweep(A)).toBe(1);
    expect(await one('SELECT status, ended_by, sdp_offer, sdp_answer FROM whatsapp_calls WHERE id=$1', [lost]))
      .toEqual({ status: 'unknown', ended_by: 'sweep', sdp_offer: null, sdp_answer: null });
    expect(await one('SELECT status, sdp_offer FROM whatsapp_calls WHERE id=$1', [live])).toEqual({ status: 'accepted', sdp_offer: 'v=0' });
    expect((await one("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND type='missed_call'", [A])).n).toBe(missedBefore);
    expect(await all("SELECT id FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2", [A, `call:${lost}:%`])).toEqual([]);
  });

  it('v2.0-b: a ringing call with a dispatched accept is never missed; it is unknown after 4 hours; a bare claim is missed', async () => {
    const dispatched = await call(A, cfgA, `wacid.s8.${seed}`, 'ringing', 200);
    const lostDispatch = await call(A, cfgA, `wacid.s9.${seed}`, 'ringing', 5 * 3600);
    const claimed = await call(A, cfgA, `wacid.s10.${seed}`, 'ringing', 200);
    await owner.query("UPDATE whatsapp_calls SET sdp_answer='v=0 answer', answered_by=$2 WHERE id=ANY($1::uuid[])", [[dispatched, lostDispatch], agentA]);
    await owner.query('UPDATE whatsapp_calls SET answered_by=$2 WHERE id=$1', [claimed, agentA]);
    await runCallsSweep(A);
    expect(await one('SELECT status, sdp_answer, answered_by::text AS answered_by FROM whatsapp_calls WHERE id=$1', [dispatched]))
      .toEqual({ status: 'ringing', sdp_answer: 'v=0 answer', answered_by: agentA });
    expect(await one('SELECT status, ended_by, sdp_offer, sdp_answer, answered_by::text AS answered_by FROM whatsapp_calls WHERE id=$1', [lostDispatch]))
      .toEqual({ status: 'unknown', ended_by: 'sweep', sdp_offer: null, sdp_answer: null, answered_by: agentA });
    expect(await one('SELECT status, answered_by FROM whatsapp_calls WHERE id=$1', [claimed])).toEqual({ status: 'missed', answered_by: null });
    expect(await all("SELECT id FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2", [A, `call:${lostDispatch}:%`])).toEqual([]);
    expect((await one("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND dedupe_key=$2", [A, `call:${claimed}:missed`])).n).toBe(2);
    await runCallsSweep(A);
    expect((await one('SELECT status FROM whatsapp_calls WHERE id=$1', [dispatched])).status).toBe('ringing');
  });

  it('v2.0-c: an outbound call still dialing after 3 minutes is closed as unknown, without an alert; a fresh one is left alone', async () => {
    const dial = async (metaId: string, age: number) => (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,answered_by,
      started_at,last_event_at,sdp_answer) VALUES($1,$2,$3,'outbound','dialing',$4,now() - make_interval(secs => $5),now(),'v=0') RETURNING id`,
    [B, cfgB, metaId, ownerB, age])).id as string;
    const listed = async () => (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_accounts_for_call_sweep()`).map((r) => r.account_id);
    const fresh = await dial(`wacid.d1.${seed}`, 60);
    expect(await listed()).not.toContain(B);
    expect(await runCallsSweep(B)).toBe(0);
    const stale = await dial(`wacid.d2.${seed}`, 200);
    expect(await listed()).toContain(B);
    expect(await runCallsSweep(B)).toBe(1);
    expect(await one('SELECT status, ended_by, sdp_answer, answered_by FROM whatsapp_calls WHERE id=$1', [stale]))
      .toEqual({ status: 'unknown', ended_by: 'sweep', sdp_answer: null, answered_by: ownerB });
    expect((await one('SELECT status FROM whatsapp_calls WHERE id=$1', [fresh])).status).toBe('dialing');
    expect(await all('SELECT id FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2', [B, `call:${stale}:%`])).toEqual([]);
    await owner.query("UPDATE whatsapp_calls SET status='failed', sdp_answer=NULL, ended_at=now() WHERE id=$1", [fresh]);
  });

  it('schedules nothing while the switch is off, and one deduped job per workspace a minute when on', async () => {
    const before = (await one('SELECT count(*)::int AS n FROM jobs WHERE type=$1', [CALLS_SWEEP_JOB])).n;
    await call(A, cfgA, `wacid.s5.${seed}`, 'ringing', 500);
    expect(await scheduleCallSweeps(Date.now(), true)).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM jobs WHERE type=$1', [CALLS_SWEEP_JOB])).n).toBe(before);

    process.env.WHATSAPP_CALLING_ENABLED = 'true';
    const now = Date.now();
    expect(await scheduleCallSweeps(now, true)).toBeGreaterThanOrEqual(1);
    expect(await scheduleCallSweeps(now + 1000)).toBe(0);
    await scheduleCallSweeps(now, true);
    const jobs = await all('SELECT payload, dedupe_key FROM jobs WHERE type=$1 AND tenant_id=$2', [CALLS_SWEEP_JOB, A]);
    expect(jobs).toEqual([{ payload: {}, dedupe_key: `calls-sweep:${A}:${Math.floor(now / 60_000)}` }]);
  });

  it('keeps the lister away from the app role', async () => {
    await expect(getPrisma().$queryRaw`SELECT * FROM crm_accounts_for_call_sweep()`).rejects.toThrow(/permission denied/);
    expect(await one("SELECT has_function_privilege('bodhinox_app', 'crm_accounts_for_call_sweep()', 'EXECUTE') AS app, has_function_privilege('bodhinox_worker', 'crm_accounts_for_call_sweep()', 'EXECUTE') AS worker"))
      .toEqual({ app: false, worker: true });
  });
});
