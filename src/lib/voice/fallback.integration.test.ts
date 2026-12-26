// ca3-b on PostgreSQL through the real route and the worker role: what the caller of each refused call gets, with the switch off and on; when a
// staff phone may be called; the limits and the one task when two calls come at once; faults; and a request repeated because the reply was lost.
import { randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/internal/voice/inbound/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { checkRateLimit, rateLimitStorageKey } from '@/lib/rate-limit';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { grantCall, inboundBody, nonce, postVoice, privateIn, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, voiceRequest, type VoiceTenant } from '@/test/tenancy/voice';
import { FALLBACK_LINE_MESSAGE_RATE, FALLBACK_MESSAGE_RATE, FORWARD_RATE } from './fallback';
import { settleWallet } from './wallet/settle';

const STAFF = `fallback-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const mobile = () => `919${randomInt(10 ** 8, 10 ** 9)}`;
const callerOf = (body: { caller_number: string }) => body.caller_number.slice(1);

/** An open transaction of another connection, rolled back at the end unless the work committed it. */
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
const lockWaits = (atLeast: number) => vi.waitFor(async () => {
  expect((await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length).toBeGreaterThanOrEqual(atLeast);
}, { timeout: 900, interval: 10 });

describe.skipIf(!fixtureDatabaseUrls())('what a refused caller gets on PostgreSQL (ca3-b)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  const phone = mobile(), logged: string[] = [];

  const forwarding = (t: VoiceTenant, number: string | null = phone, tested: string | null = number) =>
    q("UPDATE voice_lines SET fallback = 'forward', forward_number = $2, forward_allowed_number = $3 WHERE id = $1", [t.lineId, number, tested]);
  const uses = async (key: string, rate: typeof FORWARD_RATE, count: number) => { for (let i = 0; i < count; i += 1) await checkRateLimit(key, rate); };
  /** The day in India, `back` days ago. */
  const day = async (back = 0) => (await q<{ d: string }>("SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date - $1::int, 'YYYY-MM-DD') AS d", [back]))[0].d;
  const calls = (t: VoiceTenant) => q<{ status: string; end_reason: string; fallback: string | null }>(
    'SELECT status, end_reason, fallback FROM voice_calls WHERE account_id = $1 ORDER BY created_at, id', [t.accountId]);
  const tasks = (t: VoiceTenant) => q<{ title: string; contact_id: string | null; status: string; created_by: string | null; note: string | null; livekit: string }>(
    `SELECT k.title, k.contact_id::text, k.status, k.created_by::text, k.note, c.livekit_call_id AS livekit FROM tasks k JOIN voice_calls c ON c.id = k.voice_call_id
     WHERE k.account_id = $1 ORDER BY k.created_at, k.id`, [t.accountId]);
  const ring = async (t: VoiceTenant, change: object = {}) => (await postVoice('inbound', inboundBody(t, change))).body;
  const pause = (t: VoiceTenant) => q("UPDATE voice_lines SET status = 'paused' WHERE id = $1", [t.lineId]);
  const feature = (t: VoiceTenant, on: boolean) => q('UPDATE account_entitlement_overrides SET features = $2 WHERE account_id = $1', [t.accountId, JSON.stringify({ voice_agent: on })]);
  const suspend = {
    billing: (t: VoiceTenant) => q("INSERT INTO account_subscriptions(account_id, plan_id, status) VALUES($1, 'basic', 'suspended')", [t.accountId]),
    admin: (t: VoiceTenant) => q("INSERT INTO account_lifecycle(account_id, status, suspended_at, suspend_reason) VALUES($1, 'admin_suspended', now(), 'test reason')", [t.accountId]),
    closing: (t: VoiceTenant) => q("INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after) VALUES($1, 'closing', now(), now() + interval '30 days')", [t.accountId]),
    demo: (t: VoiceTenant) => q('UPDATE accounts SET is_demo = true WHERE id = $1', [t.accountId]),
  };
  /** Calls are paid, and this workspace has `paise` and a limit for the day. */
  const paid = async (t: VoiceTenant, paise: number, cap: number | null) => {
    vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
    await q('SELECT crm_platform_voice_price_set(600, NULL, $1, $2)', [STAFF, REASON]);
    await q("SELECT crm_platform_voice_wallet_entry($1, 'credit', $2, NULL, $3, $4, $5)", [t.accountId, paise + 1, randomUUID(), STAFF, REASON]);
    const [{ n }] = await q<{ n: number }>('SELECT balance_paise::int AS n FROM voice_wallets WHERE account_id = $1', [t.accountId]);
    if (n > paise) await q("SELECT crm_platform_voice_wallet_entry($1, 'correction', $2, NULL, $3, $4, $5)", [t.accountId, n - paise, randomUUID(), STAFF, REASON]);
    await q('UPDATE voice_wallets SET daily_cap_paise = $2 WHERE account_id = $1', [t.accountId, cap]);
  };
  const busy = async (t: VoiceTenant, name: string) => { await grantCall(t); vi.stubEnv(name, '1'); };

  /** Every refusal of `inbound` that a call can meet today, by what the caller gets on a line that forwards. */
  const REFUSALS: [string, string, 'forward' | 'message' | null, (t: VoiceTenant) => Promise<unknown>][] = [
    ['line_off', 'voice is off in the workspace', 'forward', (t) => q('UPDATE voice_settings SET enabled = false WHERE account_id = $1', [t.accountId])],
    ['no_agent', 'the agent is off', 'forward', (t) => q('UPDATE ai_agents SET enabled = false WHERE id = $1', [t.agentId])],
    ['line_paused', 'the line is paused', 'forward', pause],
    ['workspace_busy', 'the workspace is busy', 'forward', (t) => busy(t, 'VOICE_MAX_LIVE_CALLS_PER_WORKSPACE')],
    ['platform_busy', 'the platform is busy', 'forward', (t) => busy(t, 'VOICE_MAX_LIVE_CALLS')],
    ['voice_off', 'AI calling is off', 'forward', async () => vi.stubEnv('VOICE_AGENT_ENABLED', '')],
    ['voice_off', 'AI is off', 'forward', async () => vi.stubEnv('AI_ENABLED', 'false')],
    ['no_balance', 'the balance is used up', 'message', (t) => paid(t, 10, null)],
    ['spend_cap', 'the limit is reached', 'message', (t) => paid(t, 100_000, 100)],
    ['plan_off', 'the plan has no calls', 'message', (t) => feature(t, false)],
    ['workspace_suspended', 'suspended for billing', 'message', suspend.billing],
    ['workspace_suspended', 'suspended by an admin', null, suspend.admin],
    ['workspace_suspended', 'closing', null, suspend.closing],
    ['workspace_suspended', 'the demo workspace', null, suspend.demo],
    ['line_unknown', 'no line of ours', null, (t) => q("UPDATE voice_lines SET status = 'pending' WHERE id = $1", [t.lineId])],
  ];

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicefallback' });
    a = await setUpVoice(pair.a);
    b = await setUpVoice(pair.b);
  }, 120_000);
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: '', VOICE_LINES_ENABLED: 'true',
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    logged.length = 0;
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
    await resetVoice([a, b]);
    await q("UPDATE voice_lines SET fallback = 'message', forward_number = NULL, forward_allowed_number = NULL, rent_paid_to = NULL WHERE id = ANY($1::uuid[])", [[a.lineId, b.lineId]]);
    await q('DELETE FROM voice_wallet_holds WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
  });
  afterEach(() => {
    vi.unstubAllEnvs(); vi.restoreAllMocks();
    // After every path: no number, no text and no id of a call in any log line.
    expect(privateIn(logged.join('\n'))).toEqual([]);
    expect(logged.join('\n')).not.toContain(phone);
  });
  afterAll(async () => {
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  describe('switched off', () => {
    it.each(REFUSALS)('%s (%s): the reply has the same bytes as before, and nothing new is stored', async (code, _why, _gets, arrange) => {
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      await forwarding(a);
      await arrange(a);
      const before = await calls(a), body = inboundBody(a);
      const reply = await POST(voiceRequest('inbound', body));
      expect([reply.status, await reply.text(), [...reply.headers]]).toEqual([409, `{"error":"${code}"}`, [['cache-control', 'no-store'], ['content-type', 'application/json']]]);
      const stored = (await calls(a)).slice(before.length);
      // Refused before the line is known: nothing is stored, as before.
      expect(stored).toEqual(['voice_off', 'line_unknown'].includes(code) ? [] : [{ status: 'missed', end_reason: code, fallback: null }]);
      expect(await tasks(a)).toEqual([]);
      const again = await POST(voiceRequest('inbound', { ...body, attempt: 2 }));
      expect(await again.text()).toBe(`{"error":"${stored.length ? 'call_closed' : code}"}`);
    });
  });

  describe('switched on', () => {
    it.each(REFUSALS)('%s (%s): the caller gets %s on a line that forwards', async (code, _why, gets, arrange) => {
      await forwarding(a);
      await arrange(a);
      const body = inboundBody(a), { status, body: reply } = await postVoice('inbound', body);
      expect([status, reply.error]).toEqual([409, code]);
      if (gets === null) expect(reply).toEqual({ error: code });
      else expect(reply.fallback).toMatchObject({ mode: gets, language: 'en-IN', transfer_to: gets === 'forward' ? phone : null });
      const stored = (await calls(a)).filter((c) => c.status === 'missed');
      expect(stored).toEqual(code === 'line_unknown' ? [] : [{ status: 'missed', end_reason: code, fallback: gets }]);
      expect(await tasks(a)).toEqual(gets === 'message' ? [{ title: 'Missed call: the AI phone agent could not answer', contact_id: null, status: 'open', created_by: null, note: null, livekit: body.livekit_call_id }] : []);
      expect(JSON.stringify([await tasks(a), reply])).not.toContain(callerOf(body));
      // Never money for a refused call.
      expect(await q('SELECT 1 FROM voice_wallet_holds WHERE account_id = $1', [a.accountId])).toEqual([]);
    });
    it.each(REFUSALS.filter(([, , gets]) => gets === 'forward'))('%s (%s): the message and a task on a line that does not forward', async (code, _why, _gets, arrange) => {
      await arrange(a);
      expect(await ring(a)).toEqual({ error: code, fallback: { mode: 'message', language: 'en-IN', voice: null, text: expect.stringContaining('112'), transfer_to: null, failed_text: null } });
      expect(await tasks(a)).toHaveLength(1);
    });
    it('rent_due (wallet/rent.ts): the message and a task, never a forward', async () => {
      await forwarding(a);
      await paid(a, 100_000, null);
      await q("INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES('number_month', 5000, now() - interval '30 days', $1)", [STAFF]);
      await q("UPDATE voice_lines SET rent_paid_to = $2::date - 7 WHERE id = $1", [a.lineId, await day()]);
      expect(await ring(a)).toMatchObject({ error: 'rent_due', fallback: { mode: 'message', transfer_to: null } });
      expect(await tasks(a)).toHaveLength(1);
    });
    it('a call that is answered has no such field, and the language, the voice and the name are the line\'s own, also while its agent is off', async () => {
      expect(await ring(a)).not.toHaveProperty('fallback');
      await q("UPDATE voice_agent_profiles SET language = 'te-IN', voice_name = 'ritu', enabled = false WHERE agent_id = $1", [a.agentId]);
      try {
        const [{ name }] = await q<{ name: string }>('SELECT name FROM accounts WHERE id = $1', [a.accountId]);
        expect(await ring(a)).toMatchObject({ error: 'no_agent', fallback: { language: 'te-IN', voice: 'ritu', text: expect.stringContaining(name) } });
      } finally {
        await q("UPDATE voice_agent_profiles SET language = 'en-IN', voice_name = NULL WHERE agent_id = $1", [a.agentId]);
      }
    });
    it('a flood ends in 429 without a fallback', async () => {
      await pause(a);
      for (let i = 0; i < 30; i += 1) await checkRateLimit(`voice:line:${a.lineId}`, { limit: 30, windowMs: 60_000 });
      expect(await postVoice('inbound', inboundBody(a))).toMatchObject({ status: 429, body: { error: 'rate_limited' } });
      expect(await calls(a)).toEqual([]);
    });
  });

  describe('a staff phone is called only', () => {
    const paused = async () => { await pause(a); return (await ring(a)).fallback?.mode ?? null; };
    it('when it was tested, is the number that was tested, and is no line of ours, also not a removed one that is still rented', async () => {
      await forwarding(a, phone, null);
      expect(await paused()).toBe('message');
      await forwarding(a, phone, mobile());
      expect(await paused()).toBe('message');
      await forwarding(a);
      await q("UPDATE voice_lines SET fallback = 'message' WHERE id = $1", [a.lineId]);
      expect(await paused()).toBe('message');
      await forwarding(a);
      await q('UPDATE voice_lines SET phone_number = $2, deleted_at = now() WHERE id = $1', [b.lineId, phone]);
      try {
        expect(await paused()).toBe('message');
      } finally {
        await q('UPDATE voice_lines SET phone_number = $2, deleted_at = NULL WHERE id = $1', [b.lineId, b.number]);
      }
      expect(await paused()).toBe('forward');
    });
    it('when the caller is not the staff phone itself or a line of ours', async () => {
      await forwarding(a);
      await pause(a);
      const own = b.number.replace(/^91/, '910');
      for (const caller of [phone, phone.replace(/^91/, '910'), b.number, own]) expect((await ring(a, { caller_number: `+${caller}` })).fallback.mode).toBe('message');
      expect((await ring(a)).fallback.mode).toBe('forward');
    });
    describe('while there is money for a call', () => {
      const gates: [string, (t: VoiceTenant) => Promise<unknown>][] = [
        ['line_off', (t) => q('UPDATE voice_settings SET enabled = false WHERE account_id = $1', [t.accountId])],
        ['no_agent', (t) => q('UPDATE ai_agents SET enabled = false WHERE id = $1', [t.agentId])],
        ['voice_off', async () => vi.stubEnv('AI_ENABLED', 'false')],
      ];
      const empty: [string, number, number | null][] = [['no balance', 1_199, null], ['a spending limit that is reached', 100_000, 1_199]];
      it.each(gates.flatMap(([code, gate]) => empty.map(([why, balance, cap]) => [code, why, gate, balance, cap] as const)))('%s, with %s: the message and a task', async (code, _why, gate, balance, cap) => {
        await forwarding(a);
        await paid(a, balance, cap);
        await gate(a);
        expect(await ring(a)).toMatchObject({ error: code, fallback: { mode: 'message' } });
        expect(await tasks(a)).toHaveLength(1);
        // Two minutes are enough, as for a call of the agent.
        await paid(a, 1_200, null);
        expect(await ring(a)).toMatchObject({ error: code, fallback: { mode: 'forward' } });
      });
      it('a paused line that was active needs it too; one that was never activated does not, for the operator\'s test', async () => {
        await forwarding(a);
        await paid(a, 0, null);
        await pause(a);
        expect((await ring(a)).fallback.mode).toBe('forward');
        await q('UPDATE voice_lines SET rent_paid_to = current_date WHERE id = $1', [a.lineId]);
        expect((await ring(a)).fallback.mode).toBe('message');
      });
      it('asks without waiting for the balance, which another call may hold', async () => {
        await forwarding(a);
        await paid(a, 100_000, null);
        await q('UPDATE voice_settings SET enabled = false WHERE account_id = $1', [a.accountId]);
        await meanwhile(async (db) => {
          await db.query('SELECT 1 FROM voice_wallets WHERE account_id = $1 FOR UPDATE', [a.accountId]);
          expect((await ring(a)).fallback.mode).toBe('forward');
        });
      });
    });
    it.each([['billing', suspend.billing, 'message'], ['an admin', suspend.admin, null], ['a deletion', suspend.closing, null], ['the plan', (t: VoiceTenant) => feature(t, false), 'message']] as const)(
      'when the workspace is not stopped by %s, also if an earlier gate refused the call', async (_name, stop, gets) => {
        await forwarding(a);
        await stop(a);
        expect(await paused()).toBe(gets);
        expect(await tasks(a)).toHaveLength(gets === null ? 0 : 1);
      });
  });

  describe('two calls at once', () => {
    /** Both calls are held at the line's lock, so neither sees the other before it decides. */
    const together = (one: object, two: object) => meanwhile(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`voice_fallback:${a.lineId}`]);
      const both = Promise.all([ring(a, one), ring(a, two)]);
      await lockWaits(2);
      await db.query('COMMIT');
      return (await both).map((reply) => reply.fallback?.mode ?? null).sort();
    });
    beforeEach(() => pause(a));

    it('of one caller: one forward, then the message; the same later within the minute, and a forward again after it', async () => {
      await forwarding(a);
      const caller = { caller_number: `+${mobile()}` };
      expect(await together(caller, caller)).toEqual(['forward', 'message']);
      expect((await ring(a, caller)).fallback.mode).toBe('message');
      expect((await ring(a)).fallback.mode).toBe('forward');
      await q("UPDATE voice_calls SET started_at = started_at - interval '61 seconds' WHERE account_id = $1", [a.accountId]);
      expect((await ring(a, caller)).fallback.mode).toBe('forward');
    });
    it('of a caller who became a contact in between, and of hidden numbers, count as the same caller', async () => {
      await forwarding(a);
      const number = mobile(), caller = { caller_number: `+${number}` };
      expect((await ring(a, caller)).fallback.mode).toBe('forward');
      const [{ id }] = await q<{ id: string }>("INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Caller') RETURNING id::text", [a.accountId, a.users.owner.userId, number]);
      expect((await ring(a, caller)).fallback.mode).toBe('message');
      expect((await tasks(a))[0].contact_id).toBe(id);
      expect(await together({ caller_number: null }, { caller_number: 'anonymous' })).toEqual(['forward', 'message']);
      await q('DELETE FROM contacts WHERE id = $1', [id]);
    });
    it('of two callers when one forward of the day is left: one gets it; yesterday and another line do not count', async () => {
      await forwarding(a);
      await forwarding(b);
      await uses(`voice:fallback:forward:${a.lineId}:${await day()}`, FORWARD_RATE, FORWARD_RATE.limit - 1);
      await uses(`voice:fallback:forward:${b.lineId}:${await day(1)}`, FORWARD_RATE, FORWARD_RATE.limit);
      expect(await together({}, {})).toEqual(['forward', 'message']);
      // Deleting the calls gives nothing back.
      await q('DELETE FROM voice_calls WHERE account_id = $1', [a.accountId]);
      expect((await ring(a)).fallback.mode).toBe('message');
      await pause(b);
      expect((await ring(b)).fallback.mode).toBe('forward');
    });
    it('when one message of the minute is left for the platform: one is spoken, and both callers have their task', async () => {
      await uses('voice:fallback:message', FALLBACK_MESSAGE_RATE, FALLBACK_MESSAGE_RATE.limit - 1);
      expect(await together({}, {})).toEqual(['message', null]);
      expect((await calls(a)).map((c) => c.fallback).sort()).toEqual(['message', null]);
      expect(await tasks(a)).toHaveLength(2);
      await pause(b);
      expect(await ring(b)).toEqual({ error: 'line_paused' });
      expect(await tasks(b)).toHaveLength(1);
    });
    it('when one message of the minute is left for the line: the same, and the line uses up nothing of the platform after that', async () => {
      await uses(`voice:fallback:message:${a.lineId}`, FALLBACK_LINE_MESSAGE_RATE, FALLBACK_LINE_MESSAGE_RATE.limit - 1);
      expect(await together({}, {})).toEqual(['message', null]);
      expect(await tasks(a)).toHaveLength(2);
      expect(await q('SELECT attempts FROM auth_rate_limits WHERE key = $1', [rateLimitStorageKey('voice:fallback:message', FALLBACK_MESSAGE_RATE.windowMs)])).toEqual([{ attempts: 1 }]);
      await pause(b);
      expect((await ring(b)).fallback.mode).toBe('message');
    });
    it('a number written with the trunk 0 (910...) is the same caller, for the forward and for the task', async () => {
      const [one, two] = [mobile(), mobile()];
      const zero = (number: string) => ({ caller_number: `+${number.replace(/^91/, '910')}` });
      await ring(a, { caller_number: `+${one}` });
      await ring(a, zero(one));
      expect(await tasks(a)).toHaveLength(1);
      await forwarding(a);
      expect((await ring(a, zero(two))).fallback.mode).toBe('forward');
      expect((await ring(a, { caller_number: `+${two}` })).fallback.mode).toBe('message');
    });
    it('an open task the agent made in an answered call does not stand for the missed one', async () => {
      const caller = { caller_number: `+${mobile()}` };
      await q("UPDATE voice_lines SET status = 'active' WHERE id = $1", [a.lineId]);
      const { callId } = await grantCall(a, caller);
      await q("UPDATE voice_calls SET status = 'completed', answered_at = now(), ended_at = now() WHERE id = $1", [callId]);
      await q("INSERT INTO tasks(account_id, kind, title, voice_call_id) VALUES($1, 'manual', 'Send the price list', $2)", [a.accountId, callId]);
      await pause(a);
      await ring(a, caller);
      await ring(a, caller);
      expect((await tasks(a)).map((task) => task.title)).toEqual(['Send the price list', 'Missed call: the AI phone agent could not answer']);
    });
    it('of one caller open one task; a new one only when it was closed, is a day old, or is another caller\'s', async () => {
      const caller = { caller_number: `+${mobile()}` };
      expect(await together(caller, caller)).toEqual(['message', 'message']);
      expect(await tasks(a)).toHaveLength(1);
      await ring(a);
      expect(await tasks(a)).toHaveLength(2);
      await q("UPDATE tasks SET status = 'done' WHERE account_id = $1", [a.accountId]);
      await ring(a, caller);
      expect(await tasks(a)).toHaveLength(3);
      await q("UPDATE tasks SET created_at = created_at - interval '25 hours' WHERE account_id = $1", [a.accountId]);
      await ring(a, caller);
      expect(await tasks(a)).toHaveLength(4);
    });
    it('with hidden numbers: one task a day for the line, also when it was closed', async () => {
      expect(await together({ caller_number: null }, { caller_number: null })).toEqual(['message', 'message']);
      await q("UPDATE tasks SET status = 'done' WHERE account_id = $1", [a.accountId]);
      expect((await ring(a, { caller_number: null })).fallback.text).toContain('Please call again later.');
      expect(await tasks(a)).toHaveLength(1);
      await ring(a);
      expect(await tasks(a)).toHaveLength(2);
    });
    it('a refusal waits for its line without the platform-wide live-call lock', async () => {
      await q("UPDATE voice_lines SET status = 'active' WHERE id = $1", [a.lineId]);
      await busy(a, 'VOICE_MAX_LIVE_CALLS');
      await meanwhile(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`voice_fallback:${a.lineId}`]);
        const reply = ring(a);
        await lockWaits(1);
        expect(await q("SELECT pg_try_advisory_xact_lock(hashtext('voice_live_calls')) AS free")).toEqual([{ free: true }]);
        await db.query('COMMIT');
        expect(await reply).toMatchObject({ error: 'platform_busy', fallback: { mode: 'message' } });
      });
    });
  });

  describe('a fault never stops the refusal', () => {
    /** The database refuses one write of the feature while `work` runs. */
    const refusing = async (table: string, rule: string, work: () => Promise<void>) => {
      await q(`ALTER TABLE ${table} ADD CONSTRAINT fallback_test_fault CHECK (${rule}) NOT VALID`);
      try { await work(); } finally { await q(`ALTER TABLE ${table} DROP CONSTRAINT fallback_test_fault`); }
    };
    beforeEach(() => pause(a));
    it('in the task: the caller hears the message, and the missed call is stored', async () => {
      await refusing('tasks', "title NOT LIKE 'Missed call%'", async () => {
        expect(await ring(a)).toMatchObject({ error: 'line_paused', fallback: { mode: 'message' } });
        expect(await calls(a)).toEqual([{ status: 'missed', end_reason: 'line_paused', fallback: 'message' }]);
      });
      expect(await tasks(a)).toEqual([]);
      expect(logged.some((line) => line.includes('fallback failed') && line.includes('"what":"task"'))).toBe(true);
    });
    it('in the choice, or a line whose lock is not free within a second: refused as without the feature', async () => {
      await refusing('voice_calls', 'fallback IS NULL', async () => { expect(await ring(a)).toEqual({ error: 'line_paused' }); });
      await meanwhile(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`voice_fallback:${a.lineId}`]);
        expect(await ring(a)).toEqual({ error: 'line_paused' });
      });
      expect(await calls(a)).toEqual(Array(2).fill({ status: 'missed', end_reason: 'line_paused', fallback: null }));
      expect(await tasks(a)).toEqual([]);
    });
  });

  describe('a lost reply', () => {
    it.each(['forward', 'message'])('%s: asked again within 30 s it is the same answer, and nothing is stored twice; later the call is closed', async (mode) => {
      if (mode === 'forward') await forwarding(a);
      await pause(a);
      const body = inboundBody(a), first = await postVoice('inbound', body);
      expect(first.body.fallback.mode).toBe(mode);
      const counts = async () => [await calls(a), await tasks(a), await q("SELECT count(*)::int AS n FROM voice_call_events WHERE account_id = $1", [a.accountId]), await q('SELECT attempts FROM auth_rate_limits WHERE key = $1', [rateLimitStorageKey('voice:fallback:message', FALLBACK_MESSAGE_RATE.windowMs)])];
      const before = await counts();
      // A new agent too, and also when the reason is gone since: the caller hears what was decided.
      await q("UPDATE voice_lines SET status = 'active' WHERE id = $1", [a.lineId]);
      for (const change of [{ attempt: 2 }, { agent_instance_id: nonce() }]) expect(await postVoice('inbound', { ...body, ...change })).toMatchObject({ status: 409, body: first.body });
      expect(await counts()).toEqual(before);
      await q("UPDATE voice_calls SET started_at = started_at - interval '31 seconds', ended_at = ended_at - interval '31 seconds' WHERE account_id = $1", [a.accountId]);
      expect((await postVoice('inbound', { ...body, attempt: 3 })).body).toEqual({ error: 'call_closed' });
    });
    it('two tries that arrive together get one answer and make one call and one task', async () => {
      await pause(a);
      const body = inboundBody(a);
      const [one, two] = await meanwhile(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`voice_fallback:${a.lineId}`]);
        const both = Promise.all([postVoice('inbound', body), postVoice('inbound', { ...body, attempt: 2 })]);
        // One waits for the line, the other for the row of the first.
        await lockWaits(2);
        await db.query('COMMIT');
        return both;
      });
      expect(one.body).toMatchObject({ error: 'line_paused', fallback: { mode: 'message' } });
      expect(two.body).toEqual(one.body);
      expect([(await calls(a)).length, (await tasks(a)).length]).toEqual([1, 1]);
    });
    it('a refusal that gave nothing is repeated as it was, and the same id on another line is no repeat', async () => {
      await suspend.admin(a);
      const body = inboundBody(a);
      for (const attempt of [1, 2]) expect((await postVoice('inbound', { ...body, attempt })).body).toEqual({ error: 'workspace_suspended' });
      const other = await q<{ id: string }>("INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, status) VALUES($1, 'Second', $2, 'ST_second', 'active') RETURNING id::text", [a.accountId, mobile()]);
      const [{ phone_number }] = await q<{ phone_number: string }>('SELECT phone_number FROM voice_lines WHERE id = $1', [other[0].id]);
      expect((await postVoice('inbound', { ...body, attempt: 3, trunk_id: 'ST_second', dialled_number: `+${phone_number}` })).body).toEqual({ error: 'call_closed' });
      await q('DELETE FROM voice_lines WHERE id = $1', [other[0].id]);
    });
    it('a running call is never refused into a fallback: AI calling switched off gives the new agent voice_off alone', async () => {
      const body = inboundBody(a);
      expect((await postVoice('inbound', body)).status).toBe(200);
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      expect((await postVoice('inbound', { ...body, attempt: 2 })).body).toEqual({ error: 'voice_off' });
      expect(await calls(a)).toEqual([{ status: 'ringing', end_reason: null, fallback: null }]);
    });
  });

  it('is never charged: even a hold that should not exist is given back once the phone company confirms the answered message', async () => {
    await paid(a, 100_000, null);
    await pause(a);
    await ring(a);
    await q("UPDATE voice_calls SET provider_confirmed_at = now(), provider_duration_seconds = 40 WHERE account_id = $1", [a.accountId]);
    await q("INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) SELECT account_id, id, 3000, 600, 300 FROM voice_calls WHERE account_id = $1", [a.accountId]);
    await settleWallet(a.accountId);
    expect(await q('SELECT state, charged_paise::int AS charged, reason FROM voice_wallet_holds WHERE account_id = $1', [a.accountId])).toEqual([{ state: 'released', charged: 0, reason: 'missed' }]);
    expect(await q("SELECT 1 FROM voice_wallet_ledger WHERE account_id = $1 AND kind = 'call'", [a.accountId])).toEqual([]);
  });
});
