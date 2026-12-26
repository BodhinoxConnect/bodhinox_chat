// ca3-a on PostgreSQL through the real routes, roles and jobs: the money held before a phone call is answered, and what is taken after it.
// Never the same money twice, never a call given away or kept open by a fault, one charge per call, and nothing at all while the switch is
// off or no price is set. The price of 600 paise (10 a second) is invented. The tables themselves: wallet-tables.integration.test.ts.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { runWorkspacePurge } from '@/lib/privacy/workspace-purge';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { claimedCall, finish, grantCall, inboundBody, nonce, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, type GrantedCall, type VoiceTenant } from '@/test/tenancy/voice';
import { callEndedTx } from '../call-ended';
import { deleteVoiceCall } from '../delete-call';
import { persistProviderReceipts, receiptDedupeKey } from '../provider-receipts';
import { runVoiceStatus } from '../provider-status';
import { runVoiceCallsSweep } from '../sweep';
import { resetVoiceWalletScheduleForTests, scheduleVoiceWallets, settleWallet } from './settle';

const PRICE = 600, STAFF = `settle-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const setPrice = (paise: number) => q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [paise, STAFF, REASON]);
const dropPrices = () => q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);

interface Hold { state: string; amount: number; charged: number; seconds: number | null; max: number; reason: string | null }
const HOLD = 'SELECT state, amount_paise::int AS amount, charged_paise::int AS charged, seconds, max_seconds AS max, reason FROM voice_wallet_holds';
const holds = (t: VoiceTenant) => q<Hold>(`${HOLD} WHERE account_id = $1 ORDER BY created_at, id`, [t.accountId]);
const holdOf = async (callId: string) => (await q<Hold>(`${HOLD} WHERE call_id = $1`, [callId]))[0];
const charges = (callId: string) => q("SELECT amount_paise::int AS paise, seconds, paise_per_minute::int AS price FROM voice_wallet_ledger WHERE kind = 'call' AND call_id = $1", [callId]);
const balance = async (t: VoiceTenant) => (await q<{ n: number }>('SELECT balance_paise::int AS n FROM voice_wallets WHERE account_id = $1', [t.accountId]))[0]?.n ?? 0;
const staff = async (t: VoiceTenant, kind: string, paise: number) => (await q<{ r: { balance_paise: number; held_paise: number } }>(
  'SELECT crm_platform_voice_wallet_entry($1, $2, $3, NULL, $4, $5, $6) AS r', [t.accountId, kind, paise, randomUUID(), STAFF, REASON]))[0].r;
/** Brings the free balance to exactly this much. */
async function setFree(t: VoiceTenant, paise: number) {
  const now = await staff(t, 'credit', 1), extra = now.balance_paise - now.held_paise - paise;
  if (extra) await staff(t, extra > 0 ? 'correction' : 'credit', Math.abs(extra));
}
const ring = (t: VoiceTenant, change: object = {}) => postVoice('inbound', inboundBody(t, change));
const end = async (call: GrantedCall, seconds: number | null, change: object = {}) => {
  const reply = await postVoice('finish', finish({ answered_at_ms: Date.now(), duration_seconds: seconds, ...change }), call.token);
  expect(reply.status).toBe(200);
};
/** What provider-status.ts writes when the phone company's word covers the call. */
async function confirm(t: VoiceTenant, callId: string, seconds: number | null) {
  await q('UPDATE voice_calls SET provider_confirmed_at = now(), provider_duration_seconds = $2 WHERE id = $1', [callId, seconds]);
  await withTenant({ accountId: t.accountId, role: 'owner' }, (tx) => callEndedTx(tx, t.accountId, callId), getWorkerPrisma());
}
/** Runs the waiting voice.wallet jobs of a workspace as the worker does. Returns their keys without the call. */
async function runJobs(t: VoiceTenant): Promise<string[]> {
  const jobs = await q<Job & { dedupe_key: string }>("DELETE FROM jobs WHERE type = 'voice.wallet' AND tenant_id = $1 RETURNING *", [t.accountId]);
  for (const job of jobs) await handleJob(job);
  return jobs.map((job) => job.dedupe_key.replace(/^(voice-wallet[a-z-]*):[0-9a-f-]{36}/, '$1')).sort();
}
const older = (callId: string, interval: string) => q(`UPDATE voice_calls SET started_at = started_at - $2::interval, answered_at = answered_at - $2::interval,
  ended_at = ended_at - $2::interval, last_event_at = last_event_at - $2::interval, created_at = created_at - $2::interval WHERE id = $1`, [callId, interval]);
const lockWaits = (atLeast: number) => vi.waitFor(async () => {
  expect((await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length).toBeGreaterThanOrEqual(atLeast);
}, { timeout: 4_000, interval: 20 });
/** An open transaction of another connection. Rolled back at the end, unless the work committed it. */
async function meanwhile<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await fixtureOwnerPool().connect();
  try {
    await db.query('BEGIN');
    return await work(db);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}
const contact = async (t: VoiceTenant, phone: string, email: string | null = null) => (await q<{ id: string }>(
  "INSERT INTO contacts(account_id, user_id, phone, email, name) VALUES($1, $2, $3, $4, 'Caller') RETURNING id::text", [t.accountId, t.users.owner.userId, phone, email]))[0].id;
const newPhone = () => `9199${Math.floor(Math.random() * 1e8).toString().padStart(8, '0')}`;

describe.skipIf(!fixtureDatabaseUrls())('the money of a phone call on PostgreSQL (ca3-a)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicewallet' });
    a = await setUpVoice(pair.a);
    b = await setUpVoice(pair.b);
  }, 120_000);
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true',
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    await resetVoice([a, b]);
    const ids = [[a.accountId, b.accountId]];
    await q('DELETE FROM voice_wallet_holds WHERE account_id = ANY($1::uuid[])', ids);
    await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', ids);
    await q('UPDATE voice_wallets SET daily_cap_paise = NULL, monthly_cap_paise = NULL WHERE account_id = ANY($1::uuid[])', ids);
    await q('UPDATE voice_agent_profiles SET max_call_seconds = NULL WHERE account_id = ANY($1::uuid[])', ids);
    await dropPrices();
    await setPrice(PRICE);
    await setFree(a, 100_000);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    await dropPrices();
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  describe('before the call', () => {
    it('two calls at once cannot spend the same rupee: one is granted, one is no_balance', async () => {
      await setFree(a, 3_000);
      const replies = await meanwhile(async (db) => {
        // Both wait for the wallet, so both have passed every gate before it.
        await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        const both = Promise.all([ring(a), ring(a)]);
        await lockWaits(2);
        await db.query('COMMIT');
        return both;
      });
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(replies.find((r) => r.status === 409)!.body).toEqual({ error: 'no_balance' });
      expect(await holds(a)).toEqual([{ state: 'open', amount: 3_000, charged: 0, seconds: null, max: 300, reason: null }]);
      expect(await q("SELECT status FROM voice_calls WHERE account_id = $1 AND end_reason = 'no_balance'", [a.accountId])).toEqual([{ status: 'missed' }]);
      // The refusal asks for a look at the balance, for the notice to owners and admins.
      expect(await runJobs(a)).toEqual(['voice-wallet:missed']);
    });

    it('a call and staff taking money at once never use the same money, whoever is first', async () => {
      await setFree(a, 3_000);
      const reply = await meanwhile(async (db) => {
        await db.query("SELECT crm_platform_voice_wallet_entry($1, 'correction', 2000, NULL, $2, $3, $4)", [a.accountId, randomUUID(), STAFF, REASON]);
        const call = ring(a);
        await lockWaits(1);
        await db.query('COMMIT');
        return call;
      });
      expect(reply.body).toEqual({ error: 'no_balance' });
      expect([await balance(a), await holds(a)]).toEqual([1_000, []]);
      await setFree(a, 3_000);
      expect((await ring(a)).status).toBe(200);
      await expect(staff(a, 'correction', 1)).rejects.toThrow('wallet_balance_too_low');
    });

    it('a short balance shortens the call: the grant, the token, the call and the hold agree, and under 2 minutes it is refused', async () => {
      await setFree(a, 1_500);
      const body = inboundBody(a), before = Date.now(), { status, body: grant } = await postVoice('inbound', body);
      expect([status, grant.max_call_seconds]).toEqual([200, 150]);
      expect(Math.abs(grant.expires_at_ms - before - 450_000)).toBeLessThan(10_000);
      expect(await q('SELECT max_call_seconds FROM voice_calls WHERE livekit_call_id = $1', [body.livekit_call_id])).toEqual([{ max_call_seconds: 150 }]);
      expect(await holds(a)).toEqual([{ state: 'open', amount: 1_500, charged: 0, seconds: null, max: 150, reason: null }]);
      await setFree(a, 1_200);
      expect((await ring(a)).body.max_call_seconds).toBe(120);
      await setFree(a, 1_199);
      expect((await ring(a)).body).toEqual({ error: 'no_balance' });
      // An agent whose own limit is shorter needs only that.
      await q('UPDATE voice_agent_profiles SET max_call_seconds = 60 WHERE account_id = $1', [a.accountId]);
      expect((await ring(a)).body.max_call_seconds).toBe(60);
      expect((await holds(a)).map((h) => h.amount)).toEqual([1_500, 1_200, 600]);
    });

    it('a call refused because the workspace or the platform is busy leaves no hold', async () => {
      vi.stubEnv('VOICE_MAX_LIVE_CALLS_PER_WORKSPACE', '1');
      expect((await ring(a)).status).toBe(200);
      expect((await ring(a)).body).toEqual({ error: 'workspace_busy' });
      vi.stubEnv('VOICE_MAX_LIVE_CALLS_PER_WORKSPACE', '500'); vi.stubEnv('VOICE_MAX_LIVE_CALLS', '1');
      expect((await ring(a)).body).toEqual({ error: 'platform_busy' });
      expect(await holds(a)).toHaveLength(1);
    });

    it('a second try and a new agent after a crash keep the one hold and the same limit', async () => {
      await setFree(a, 1_500);
      const body = inboundBody(a), limits = [(await postVoice('inbound', body)).body.max_call_seconds];
      const first = await holds(a);
      limits.push((await postVoice('inbound', { ...body, attempt: 2 })).body.max_call_seconds);
      const taken = await postVoice('inbound', { ...body, agent_instance_id: nonce() });
      expect([taken.status, taken.body.reissued]).toEqual([200, true]);
      expect([...limits, taken.body.max_call_seconds]).toEqual([150, 150, 150]);
      expect(await holds(a)).toEqual(first);
    });

    it('day and month limits count India time and the calls that began then; they stop or shorten the next call only', async () => {
      const past = (at: string, paise: number) => q(`INSERT INTO voice_wallet_holds(account_id, call_id, state, amount_paise, charged_paise, paise_per_minute, max_seconds, created_at, settled_at)
        VALUES($1, gen_random_uuid(), 'charged', $2, $2, 600, 900, ${at}, now())`, [a.accountId, paise]);
      const caps = (day: number | null, month: number | null) => q('UPDATE voice_wallets SET daily_cap_paise = $2, monthly_cap_paise = $3 WHERE account_id = $1', [a.accountId, day, month]);
      const clear = () => q('DELETE FROM voice_wallet_holds WHERE account_id = $1', [a.accountId]);
      await past("date_trunc('day', now(), 'Asia/Kolkata') - interval '1 second'", 5_000);
      await caps(5_000, null);
      expect((await ring(a)).body.max_call_seconds).toBe(300);
      // 3,000 of 5,000 are held by the call that is running; 2,000 pay for a shorter one, and then nothing is left.
      expect((await ring(a)).body.max_call_seconds).toBe(200);
      expect((await ring(a)).body).toEqual({ error: 'spend_cap' });
      expect((await holds(a)).filter((h) => h.state === 'open')).toHaveLength(2);
      expect(await runJobs(a)).toEqual(['voice-wallet:missed']);
      await clear();
      await past("date_trunc('day', now(), 'Asia/Kolkata')", 5_000);
      expect((await ring(a)).body).toEqual({ error: 'spend_cap' });
      await clear();
      await past("date_trunc('month', now(), 'Asia/Kolkata') - interval '1 second'", 5_000);
      await caps(null, 5_000);
      expect((await ring(a)).body.max_call_seconds).toBe(300);
      await past("date_trunc('month', now(), 'Asia/Kolkata')", 2_000);
      expect((await ring(a)).body).toEqual({ error: 'spend_cap' });
      // The smaller of the two gives the reason.
      await setFree(a, 0);
      await caps(null, 100_000);
      expect((await ring(a)).body).toEqual({ error: 'no_balance' });
    });

    it('another workspace cannot use this money, and settling it touches nothing here', async () => {
      const call = await grantCall(a);
      await end(call, 100);
      expect((await ring(b)).body).toEqual({ error: 'no_balance' });
      await settleWallet(b.accountId);
      expect((await holdOf(call.callId)).seconds).toBeNull();
      expect(await holds(b)).toEqual([]);
    });
  });

  describe('switched off, or no price', () => {
    /** The answer and the rows of one call that is granted, ended and confirmed, without what differs from call to call. */
    async function oneCall(t: VoiceTenant) {
      const body = inboundBody(t), { status, body: grant } = await postVoice('inbound', body);
      const [row] = await q<{ id: string }>('SELECT id::text FROM voice_calls WHERE livekit_call_id = $1', [body.livekit_call_id]);
      await end({ token: grant.token, callId: row.id, livekitCallId: body.livekit_call_id }, 100);
      await confirm(t, row.id, 90);
      const [stored] = await q(`SELECT status, max_call_seconds, duration_seconds, provider_duration_seconds, end_reason,
        (SELECT array_agg(e.kind ORDER BY e.kind) FROM voice_call_events e WHERE e.call_id = c.id) AS events FROM voice_calls c WHERE id = $1`, [row.id]);
      return { status, keys: Object.keys(grant).sort(), seconds: grant.max_call_seconds, stored,
        jobs: (await q<{ type: string }>('DELETE FROM jobs WHERE tenant_id = $1 RETURNING type', [t.accountId])).map((j) => j.type).sort() };
    }
    it.each<[string, () => Promise<unknown>]>([
      ['the switch is off', async () => vi.stubEnv('VOICE_WALLET_ENABLED', '')],
      ['no price is set', dropPrices],
      ['the price has not started yet', async () => { await dropPrices(); await q("SELECT crm_platform_voice_price_set(600, now() + interval '1 day', $1, $2)", [STAFF, REASON]); }],
    ])('%s: the same answer and rows as a paid call, no hold, no job, no charge, and an empty wallet stops nothing', async (_name, arrange) => {
      const paid = await oneCall(a);
      expect(paid.jobs).toContain('voice.wallet');
      await setFree(b, 0);
      await arrange();
      const free = await oneCall(b);
      expect(free).toEqual({ ...paid, jobs: paid.jobs.filter((type) => type !== 'voice.wallet') });
      expect([await holds(b), await balance(b)]).toEqual([[], 0]);
    });

    it('switched off after use, a hold that is open still settles', async () => {
      const call = await grantCall(a), before = await balance(a);
      vi.stubEnv('VOICE_WALLET_ENABLED', ''); vi.stubEnv('VOICE_AGENT_ENABLED', '');
      await q("UPDATE voice_calls SET status = 'completed', answered_at = started_at, ended_at = now(), duration_seconds = 100 WHERE id = $1", [call.callId]);
      await confirm(a, call.callId, 100);
      expect(await runJobs(a)).toEqual(['voice-wallet:completed:confirmed']);
      expect((await holdOf(call.callId)).state).toBe('charged');
      expect(await balance(a)).toBe(before - 1_000);
    });
  });

  describe('after the call', () => {
    it.each([['shorter', 80, 80], ['longer', 140, 100], ['unknown', null, 100]] as const)('the length of the phone company is %s: one charge of the smaller length, and the rest is free again', async (_name, theirs, taken) => {
      const call = await grantCall(a), before = await balance(a);
      await end(call, 100);
      expect(await runJobs(a)).toEqual(['voice-wallet:completed']);
      // Not confirmed yet: nothing is taken, and what the call cannot need any more is free.
      expect(await holdOf(call.callId)).toEqual({ state: 'open', amount: 1_000, charged: 0, seconds: 100, max: 300, reason: null });
      expect([await charges(call.callId), await balance(a)]).toEqual([[], before]);
      await confirm(a, call.callId, theirs);
      expect(await runJobs(a)).toEqual(['voice-wallet:completed:confirmed']);
      expect(await holdOf(call.callId)).toEqual({ state: 'charged', amount: 1_000, charged: taken * 10, seconds: taken, max: 300, reason: null });
      expect(await charges(call.callId)).toEqual([{ paise: -taken * 10, seconds: taken, price: PRICE }]);
      expect(await balance(a)).toBe(before - taken * 10);
      // A length that comes after the charge changes nothing.
      await q('UPDATE voice_calls SET provider_duration_seconds = 5 WHERE id = $1', [call.callId]);
      await settleWallet(a.accountId);
      expect(await charges(call.callId)).toHaveLength(1);
      expect(await balance(a)).toBe(before - taken * 10);
    });

    it('settling twice, and at the same time, charges once', async () => {
      const call = await grantCall(a), before = await balance(a);
      await end(call, 100);
      await confirm(a, call.callId, 100);
      await meanwhile(async (db) => {
        await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        const both = Promise.all([settleWallet(a.accountId), settleWallet(a.accountId)]);
        await lockWaits(2);
        await db.query('COMMIT');
        await both;
      });
      await settleWallet(a.accountId);
      expect(await charges(call.callId)).toEqual([{ paise: -1_000, seconds: 100, price: PRICE }]);
      expect(await balance(a)).toBe(before - 1_000);
    });

    it('a call longer than its limit costs its limit, and a call of 0 seconds costs nothing', async () => {
      await setFree(a, 1_500);
      const long = await grantCall(a);
      await end(long, 170);
      await confirm(a, long.callId, 175);
      await runJobs(a);
      expect(await holdOf(long.callId)).toMatchObject({ state: 'charged', charged: 1_500, seconds: 150 });
      expect(await balance(a)).toBe(0);
      await setFree(a, 3_000);
      // Written directly: 0 seconds of a call that was answered.
      const none = await grantCall(a);
      await q("UPDATE voice_calls SET status = 'completed', answered_at = started_at, ended_at = now(), duration_seconds = 0 WHERE id = $1", [none.callId]);
      await settleWallet(a.accountId);
      expect(await holdOf(none.callId)).toMatchObject({ state: 'open', amount: 1, seconds: 0 });
      await confirm(a, none.callId, 0);
      await runJobs(a);
      expect(await holdOf(none.callId)).toMatchObject({ state: 'released', charged: 0, reason: 'no_cost' });
      expect([await charges(none.callId), await balance(a)]).toEqual([[], 3_000]);
    });

    it.each<[string, string, string]>([
      ['nobody answered', "status = 'missed', end_reason = 'not_answered', answered_at = NULL, duration_seconds = NULL", 'missed'],
      ['it failed', "status = 'failed', end_reason = 'service_error'", 'failed'],
      ['the voice service broke', "end_reason = 'service_error'", 'our_fault'],
      ['the phone company broke', "end_reason = 'provider_error'", 'our_fault'],
      ['our length is missing after an hour', "duration_seconds = NULL, ended_at = now() - interval '61 minutes', provider_confirmed_at = now() - interval '61 minutes'", 'no_length'],
      ['no word came for three days', "status = 'unknown', duration_seconds = NULL, provider_confirmed_at = NULL, ended_at = now() - interval '73 hours'", 'no_word'],
    ])('not charged when %s', async (_name, change, reason) => {
      const call = await grantCall(a), before = await balance(a);
      await q(`UPDATE voice_calls SET status = 'completed', started_at = now() - interval '80 hours', answered_at = now() - interval '80 hours', ended_at = now(),
        duration_seconds = 100, provider_confirmed_at = now(), provider_duration_seconds = 100 WHERE id = $1`, [call.callId]);
      await q(`UPDATE voice_calls SET ${change} WHERE id = $1`, [call.callId]);
      await settleWallet(a.accountId);
      expect(await holdOf(call.callId)).toEqual({ state: 'released', amount: 3_000, charged: 0, seconds: null, max: 300, reason });
      expect([await charges(call.callId), await balance(a)]).toEqual([[], before]);
    });

    it('not charged when the phone company\'s records were read and do not have it; until then it waits', async () => {
      const call = await grantCall(a);
      await end(call, 100);
      await older(call.callId, '2 hours');
      const [known] = await q<{ read_to: Date | null }>("SELECT read_to FROM voice_provider_checks WHERE provider = 'plivo'");
      const readTo = (at: string) => q(`INSERT INTO voice_provider_checks(provider, read_to) VALUES('plivo', ${at}) ON CONFLICT (provider) DO UPDATE SET read_to = EXCLUDED.read_to`);
      try {
        await readTo("now() - interval '3 hours'");
        await settleWallet(a.accountId);
        expect(await holdOf(call.callId)).toMatchObject({ state: 'open', seconds: 100 });
        await readTo('now()');
        await settleWallet(a.accountId);
        expect(await holdOf(call.callId)).toMatchObject({ state: 'released', reason: 'not_confirmed', charged: 0 });
      } finally {
        await q("UPDATE voice_provider_checks SET read_to = $1 WHERE provider = 'plivo'", [known?.read_to ?? null]);
      }
    });

    it('a browser test holds and costs nothing, also with an empty wallet', async () => {
      await setFree(a, 0);
      const { callId, claim } = await claimedCall(a), reply = await postVoice('claim', { claim, service_version: 'test-1' });
      expect(reply.status).toBe(200);
      await end({ token: reply.body.token, callId, livekitCallId: '' }, 50);
      expect([await holds(a), await runJobs(a), await balance(a)]).toEqual([[], [], 0]);
    });

    it('a call of 15 minutes keeps its hold while it lives, and no other call can use that money', async () => {
      await setFree(a, 9_500);
      await q('UPDATE voice_agent_profiles SET max_call_seconds = 900 WHERE account_id = $1', [a.accountId]);
      const call = await grantCall(a);
      await q("UPDATE voice_calls SET status = 'in_progress', started_at = now() - interval '16 minutes', answered_at = now() - interval '15 minutes' WHERE id = $1", [call.callId]);
      await settleWallet(a.accountId);
      expect(await holdOf(call.callId)).toEqual({ state: 'open', amount: 9_000, charged: 0, seconds: null, max: 900, reason: null });
      expect((await ring(a)).body).toEqual({ error: 'no_balance' });
    });

    it('the agent dies after the hold: the 5-minute turn finds it; a late end is charged, and a call that stays without our length is free', async () => {
      const late = await grantCall(a), silent = await grantCall(a), before = await balance(a);
      for (const call of [late, silent]) await older(call.callId, '10 minutes');
      expect(await runVoiceCallsSweep(a.accountId)).toBe(2);
      expect(await runJobs(a)).toEqual(['voice-wallet:unknown', 'voice-wallet:unknown']);
      expect((await holds(a)).map((h) => h.state)).toEqual(['open', 'open']);
      await end(late, 100);
      await q("UPDATE voice_calls SET status = 'completed', answered_at = started_at, ended_at = now(), end_reason = 'provider_ended' WHERE id = $1", [silent.callId]);
      for (const call of [late, silent]) await confirm(a, call.callId, 100);
      // As if every job of the calls was lost, with the switches off.
      await q('DELETE FROM jobs WHERE tenant_id = $1', [a.accountId]);
      vi.stubEnv('VOICE_WALLET_ENABLED', ''); vi.stubEnv('VOICE_AGENT_ENABLED', '');
      resetVoiceWalletScheduleForTests();
      const now = Date.now();
      expect(await scheduleVoiceWallets(now)).toBeGreaterThanOrEqual(1);
      expect(await scheduleVoiceWallets(now)).toBe(0);
      expect(await runJobs(a)).toEqual([`voice-wallet-sweep:${Math.floor(now / 300_000)}`]);
      expect(await holdOf(late.callId)).toMatchObject({ state: 'charged', charged: 1_000 });
      expect(await holdOf(silent.callId)).toMatchObject({ state: 'open', amount: 3_000 });
      await older(silent.callId, '61 minutes');
      // Confirmed only now: our own report may still come.
      await settleWallet(a.accountId);
      expect(await holdOf(silent.callId)).toMatchObject({ state: 'open' });
      await q("UPDATE voice_calls SET provider_confirmed_at = now() - interval '61 minutes' WHERE id = $1", [silent.callId]);
      await settleWallet(a.accountId);
      expect(await holdOf(silent.callId)).toMatchObject({ state: 'released', reason: 'no_length' });
      expect(await balance(a)).toBe(before - 1_000);
    });

    it('a real report of the phone company charges the call through its own job', async () => {
      const caller = newPhone(), started = new Date(), call = await grantCall(a, { caller_number: `+${caller}` }), callUuid = `wallet-${randomUUID()}`;
      await end(call, 1);
      try {
        await persistProviderReceipts('webhook', [{ callUuid, direction: 'inbound', lineNumber: a.number, callerNumber: caller, initiatedAt: started, answeredAt: started, endedAt: new Date(),
          durationSeconds: 1, hangupCode: 4000, hangupSource: 'customer' }]);
        const [{ id }] = await q<{ id: string }>('SELECT id::text FROM voice_webhook_receipts WHERE dedupe_key = $1', [receiptDedupeKey('webhook', callUuid)]);
        await runVoiceStatus({ receiptId: id, look: 0 });
        expect(await runJobs(a)).toEqual(['voice-wallet:completed', 'voice-wallet:completed:confirmed']);
        expect(await charges(call.callId)).toEqual([{ paise: -10, seconds: 1, price: PRICE }]);
      } finally {
        await q('DELETE FROM voice_webhook_receipts WHERE call_uuid = $1', [callUuid]);
        await q("DELETE FROM jobs WHERE type = 'voice.status' AND lane_key = $1", [`voice:${callUuid}`]);
      }
    });

    it('the usage report shows the same calls, seconds and money as the charges, also after a new price', async () => {
      const report = async () => (await q<Record<string, number>>(`SELECT sum(chargeable_calls)::int AS calls, sum(chargeable_seconds)::int AS seconds, sum(cost_paise)::int AS paise,
          sum(charged_calls)::int AS charged_calls, sum(charged_seconds)::int AS charged_seconds, sum(charged_paise)::int AS charged_paise
        FROM crm_platform_voice_usage((now() AT TIME ZONE 'Asia/Kolkata')::date - 1, (now() AT TIME ZONE 'Asia/Kolkata')::date)`))[0];
      const before = await report(), money = await balance(a);
      const old = [await grantCall(a), await grantCall(a)];
      // The price of a call is that of its start. 661 leaves a part of a paisa to drop.
      await setPrice(661);
      const fresh = [await grantCall(a), await grantCall(a)];
      const lengths: [GrantedCall, number, number | null][] = [[old[0], 100, 80], [old[1], 7, null], [fresh[0], 299, 400], [fresh[1], 61, 61]];
      for (const [call, ours, theirs] of lengths) { await end(call, ours); await confirm(a, call.callId, theirs); }
      const missed = await grantCall(a);
      await end(missed, null, { outcome: 'not_answered', reason: 'not_answered', answered_at_ms: null });
      await runJobs(a);
      const after = await report(), added = Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value - before[key]]));
      const paise = 800 + 70 + Math.floor((299 * 661) / 60) + Math.floor((61 * 661) / 60);
      expect(added).toEqual({ calls: 4, seconds: 447, paise, charged_calls: 4, charged_seconds: 447, charged_paise: paise });
      expect(await balance(a)).toBe(money - paise);
      expect(await holdOf(missed.callId)).toMatchObject({ state: 'released', reason: 'missed' });
    });
  });

  describe('a call that is removed', () => {
    const admin = () => ({ ...a.users.owner.context, userId: a.users.owner.userId });

    it('is charged by its stored length when it is deleted or its contact is erased before the proof', async () => {
      const who = newPhone(), person = await contact(a, who), before = await balance(a);
      const deleted = await grantCall(a), erased = await grantCall(a, { caller_number: `+${who}` });
      await end(deleted, 100); await end(erased, 50);
      await runJobs(a);
      await deleteVoiceCall(admin(), deleted.callId);
      expect(await runContactErasure(a.accountId, { contactId: person }, randomUUID())).toMatchObject({ voiceCalls: 1 });
      expect(await q('SELECT 1 FROM voice_calls WHERE account_id = $1', [a.accountId])).toEqual([]);
      await settleWallet(a.accountId);
      expect(await holdOf(deleted.callId)).toMatchObject({ state: 'charged', charged: 1_000, seconds: 100 });
      expect(await holdOf(erased.callId)).toMatchObject({ state: 'charged', charged: 500, seconds: 50 });
      expect(await balance(a)).toBe(before - 1_500);
    });

    it('is charged too when it goes before the first settling, by the smaller length and never above its limit', async () => {
      const who = newPhone(), person = await contact(a, who), before = await balance(a);
      const deleted = await grantCall(a), erased = await grantCall(a, { caller_number: `+${who}` }), confirmed = await grantCall(a), long = await grantCall(a);
      await end(deleted, 100); await end(erased, 50); await end(confirmed, 100); await end(long, 320);
      await confirm(a, confirmed.callId, 80);
      for (const call of [deleted, confirmed, long]) await deleteVoiceCall(admin(), call.callId);
      expect(await runContactErasure(a.accountId, { contactId: person }, randomUUID())).toMatchObject({ voiceCalls: 1 });
      expect(await holdOf(deleted.callId)).toEqual({ state: 'open', amount: 3_000, charged: 0, seconds: 100, max: 300, reason: null });
      // The job was queued with the end of the call and outlives it.
      await runJobs(a);
      for (const [call, seconds] of [[deleted, 100], [erased, 50], [confirmed, 80], [long, 300]] as const)
        expect(await holdOf(call.callId)).toMatchObject({ state: 'charged', charged: seconds * 10, seconds });
      expect(await balance(a)).toBe(before - 5_300);
    });

    it('is free when there was nothing to pay for: our own fault, nobody answered, or no length of ours', async () => {
      const before = await balance(a), calls: GrantedCall[] = [];
      for (const change of ["end_reason = 'service_error'", "end_reason = 'provider_error'", "status = 'missed', answered_at = NULL, duration_seconds = NULL", 'duration_seconds = NULL']) {
        const call = await grantCall(a);
        await q("UPDATE voice_calls SET status = 'completed', answered_at = started_at, ended_at = now(), duration_seconds = 100, end_reason = 'caller_hung_up' WHERE id = $1", [call.callId]);
        await q(`UPDATE voice_calls SET ${change} WHERE id = $1`, [call.callId]);
        await q('UPDATE voice_call_tokens SET slot_until = NULL WHERE call_id = $1', [call.callId]);
        await deleteVoiceCall(admin(), call.callId);
        calls.push(call);
      }
      await settleWallet(a.accountId);
      for (const call of calls) expect(await holdOf(call.callId)).toMatchObject({ state: 'released', reason: 'call_gone', charged: 0, seconds: null });
      expect(await balance(a)).toBe(before);
    });

    it('our length that comes after the end from the phone company waits for the next turn at most, also when the call is deleted first', async () => {
      const kept = await grantCall(a), gone = await grantCall(a), before = await balance(a);
      for (const call of [kept, gone]) {
        await q("UPDATE voice_calls SET status = 'completed', answered_at = started_at, ended_at = now(), ended_by = 'provider', end_reason = 'provider_ended' WHERE id = $1", [call.callId]);
        await confirm(a, call.callId, 100);
      }
      await runJobs(a);
      expect((await holds(a)).map((h) => [h.state, h.seconds])).toEqual([['open', null], ['open', null]]);
      for (const call of [kept, gone]) await end(call, 90);
      // No job of its own, only the 5-minute turn.
      expect(await runJobs(a)).toEqual([]);
      await deleteVoiceCall(admin(), gone.callId);
      resetVoiceWalletScheduleForTests();
      await scheduleVoiceWallets();
      await runJobs(a);
      for (const call of [kept, gone]) expect(await holdOf(call.callId)).toMatchObject({ state: 'charged', charged: 900, seconds: 90 });
      expect(await balance(a)).toBe(before - 1_800);
    });

    it('a settling that is stuck holds up no end, delete, merge or erasure, and it waits for none of them', async () => {
      const [one, two] = [newPhone(), newPhone()], first = await contact(a, one), second = await contact(a, two), kept = await contact(a, '', `${randomUUID()}@example.invalid`);
      const running = await grantCall(a), gone = await grantCall(a);
      const merged = await grantCall(a, { caller_number: `+${one}` }), erased = await grantCall(a, { caller_number: `+${two}` });
      for (const call of [gone, merged, erased]) await end(call, 100);
      await meanwhile(async (db) => {
        // Every lock of settleWallet().
        await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR KEY SHARE', [a.accountId]);
        await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        await db.query('UPDATE voice_wallet_holds SET seconds = 100 WHERE account_id = $1', [a.accountId]);
        await end(running, 100);
        await deleteVoiceCall(admin(), gone.callId);
        await withTenant(admin(), (tx) => tx.$queryRaw`SELECT crm_merge_contacts(${kept}::uuid, ${first}::uuid, true)::text`, getPrisma());
        expect(await runContactErasure(a.accountId, { contactId: second }, randomUUID())).toMatchObject({ voiceCalls: 1 });
      });
      expect(await q('SELECT contact_id::text FROM voice_calls WHERE id = $1', [merged.callId])).toEqual([{ contact_id: kept }]);
      await meanwhile(async (db) => {
        // Every lock of a merge, an erasure or a delete.
        await db.query('SELECT 1 FROM contacts WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        await db.query('SELECT 1 FROM voice_calls WHERE account_id = $1 FOR UPDATE', [a.accountId]);
        await settleWallet(a.accountId);
      });
      expect(await holdOf(running.callId)).toMatchObject({ state: 'open', seconds: 100 });
      // The price of never waiting: the settling that had these holds was undone, so their length is lost and the calls are free.
      for (const call of [gone, erased]) expect(await holdOf(call.callId)).toMatchObject({ state: 'released', reason: 'call_gone' });
    });

    it('settling and the purge of the workspace at the same time end without a deadlock, and nothing is left', async () => {
      const extra = await createTenantPair({ label: 'voicewalletpurge' }), c = await setUpVoice(extra.a);
      vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await setFree(c, 5_000);
        const call = await grantCall(c);
        await end(call, 100);
        await confirm(c, call.callId, 100);
        await q("INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now(), now() - interval '1 day')", [c.accountId]);
        const [purged] = await meanwhile(async (db) => {
          await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR KEY SHARE', [c.accountId]);
          await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [c.accountId]);
          const both = Promise.all([runWorkspacePurge(c.accountId, { WORKSPACE_PURGE_ENABLED: 'true' }), settleWallet(c.accountId)]);
          await lockWaits(2);
          await db.query('COMMIT');
          return both;
        });
        expect(purged.state).toBe('purged');
        for (const table of ['voice_wallets', 'voice_wallet_holds', 'voice_wallet_ledger']) expect(await q(`SELECT 1 FROM ${table} WHERE account_id = $1`, [c.accountId]), table).toEqual([]);
        await expect(settleWallet(c.accountId)).resolves.toBeUndefined();
      } finally {
        await q('DELETE FROM billing_reconciliation_items WHERE source_ref = $1', [c.accountId]);
        await q('DELETE FROM workspace_purges WHERE account_id = $1', [c.accountId]);
        await cleanupTenants([c.accountId, extra.b.accountId]);
      }
    });
  });

  describe('a fault in the money', () => {
    it('refuses a new call and stores nothing, but never stops a call from ending', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const call = await grantCall(a);
      await q('REVOKE SELECT ON voice_wallet_holds FROM bodhinox_worker');
      try {
        const refused = await ring(a);
        expect(refused.status).toBeGreaterThanOrEqual(500);
        expect(refused.body.token).toBeUndefined();
        await end(call, 100);
      } finally {
        await q('GRANT SELECT ON voice_wallet_holds TO bodhinox_worker');
      }
      expect(await q('SELECT id::text, status, duration_seconds FROM voice_calls WHERE account_id = $1', [a.accountId])).toEqual([{ id: call.callId, status: 'completed', duration_seconds: 100 }]);
      expect(errors.mock.calls.map(([text]) => text)).toContain('[voice] settling was not queued');
      expect(await runJobs(a)).toEqual([]);
      resetVoiceWalletScheduleForTests();
      await scheduleVoiceWallets();
      expect(await runJobs(a)).toHaveLength(1);
      expect(await holdOf(call.callId)).toMatchObject({ state: 'open', seconds: 100 });
    });

    it('a balance that differs from its ledger opens one item for staff a day, and nothing is changed', async () => {
      const move = async (paise: number) => {
        await q('ALTER TABLE voice_wallets DISABLE TRIGGER voice_wallets_balance_guard');
        try { await q('UPDATE voice_wallets SET balance_paise = balance_paise + $2 WHERE account_id = $1', [a.accountId, paise]); }
        finally { await q('ALTER TABLE voice_wallets ENABLE TRIGGER voice_wallets_balance_guard'); }
      };
      const items = () => q("SELECT account_id::text, status, detail FROM billing_reconciliation_items WHERE kind = 'wallet_mismatch' AND source_ref LIKE $1", [`wallet:${a.accountId}:%`]);
      await settleWallet(a.accountId);
      expect(await items()).toEqual([]);
      const right = await balance(a);
      await move(7);
      try {
        await settleWallet(a.accountId);
        await settleWallet(a.accountId);
        expect(await items()).toEqual([{ account_id: a.accountId, status: 'open', detail: { balance_paise: right + 7, ledger_paise: right } }]);
        expect(await balance(a)).toBe(right + 7);
      } finally {
        await move(-7);
        await q('DELETE FROM billing_reconciliation_items WHERE account_id = $1', [a.accountId]);
      }
    });
  });
});
