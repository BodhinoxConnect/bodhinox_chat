// ca1-d: the phone company's side of AI calls on a real PostgreSQL (prisma/migrations/20270411211000_voice_line_status): who may read
// and write the two tables, their CHECKs, whose line a number was at a time, the numbers of the operations alert and of the console,
// and that the confirmation rule in the SQL is the one in confirmation.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { voiceConfirmation, type VoiceConfirmation } from './confirmation';

const connectionString = process.env.TEST_DATABASE_URL;
const A = randomUUID(), B = randomUUID(), owner = randomUUID();
const seed = String(Date.now()).slice(-8);
type Row = Record<string, unknown>;
type Role = 'app' | 'auth' | 'platform' | 'worker';

let pool: pg.Pool;
let savedCheck: Row | undefined;
let serial = 0;
const next = () => ++serial;
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Row[];
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
/** As a constrained role, and always rolled back. */
async function as(role: Role, sql: string, params: unknown[] = [], account = ''): Promise<Row[]> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL ROLE bodhinox_${role}`);
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.account_role','owner',true)", [account]);
    return (await db.query(sql, params)).rows as Row[];
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    db.release();
  }
}
const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code ?? String(error));
const DENIED = '42501', UNIQUE = '23505', CHECK = '23514';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const insert = (table: string, row: Row, returning = 'id') => {
  const names = Object.keys(row);
  return one(`INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING ${returning}`, Object.values(row));
};
const lineIn = async (account: string, over: Row = {}) => {
  const n = next(), number = (over.phone_number as string) ?? `9181${String(n).padStart(3, '0')}${seed.slice(-5)}`;
  const { id } = await insert('voice_lines', { account_id: account, label: `Line ${n}`, phone_number: number, sip_trunk_id: `ST_d${seed}_${n}`, status: 'active', ...over });
  return { id: id as string, number };
};
/** An ended, unanswered phone call by default. */
const callIn = async (account: string, over: Row = {}) => (await insert('voice_calls', { account_id: account, channel: 'pstn', direction: 'inbound',
  status: 'missed', livekit_call_id: `SCL_d${seed}_${next()}`, max_call_seconds: 300, started_at: ago(31), ended_at: ago(30), ...over })).id as string;
const receiptRow = (over: Row = {}): Row => ({ source: 'record', dedupe_key: randomBytes(32).toString('hex'), call_uuid: `t${seed}-${randomUUID()}`,
  direction: 'inbound', initiated_at: ago(31), ended_at: ago(30), ...over });
const receiptIn = async (over: Row = {}) => (await insert('voice_webhook_receipts', receiptRow(over))).id as string;
const finished = (outcome: string, over: Row = {}): Row => ({ outcome, processed_at: ago(1), ...over });
const readTo = (at: Date | null) => all(`INSERT INTO voice_provider_checks(provider, read_to, last_ok_at) VALUES('plivo', $1, now())
  ON CONFLICT (provider) DO UPDATE SET read_to=EXCLUDED.read_to, last_ok_at=EXCLUDED.last_ok_at, last_error=NULL, last_error_at=NULL`, [at]);

const ops = async () => (await as('worker', 'SELECT * FROM crm_ops_voice()'))[0] as Record<string, number | null>;
type Counts = Record<string, number>;
const summary = async () => (await as('platform', 'SELECT crm_platform_voice_summary() AS s'))[0].s as Row & { lines: Counts; last_24h: Counts; last_7d: Counts; reply_7d: Record<string, number | null> };
const problems = async (limit: number | null = 100) => await as('platform', 'SELECT * FROM crm_platform_voice_problems($1)', [limit]);
/** What changed, so rows of other tests in the shared database do not matter. */
const delta = (before: Record<string, number | null>, after: Record<string, number | null>, skip: string[] = []) =>
  Object.fromEntries(Object.keys(after).filter((k) => !skip.includes(k) && after[k] !== before[k]).map((k) => [k, (after[k] ?? 0) - (before[k] ?? 0)]));

const TABLES = ['voice_webhook_receipts', 'voice_provider_checks'];

describe.skipIf(!connectionString)("the phone company's reports on PostgreSQL (ca1-d)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 4 });
    if (!/test/i.test((await one('SELECT current_database() AS name')).name as string)) throw new Error('Requires an isolated test database');
    savedCheck = await one("SELECT * FROM voice_provider_checks WHERE provider='plivo'");
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Voice test','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Line status A',$3),($2,'Line status B',$3)", [A, B, owner]);
  });
  beforeEach(async () => {
    await all('DELETE FROM voice_calls WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await all('DELETE FROM voice_lines WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await all('DELETE FROM voice_webhook_receipts WHERE call_uuid LIKE $1', [`t${seed}-%`]);
    await readTo(new Date());
  });
  afterAll(async () => {
    try {
      await all('DELETE FROM voice_webhook_receipts WHERE call_uuid LIKE $1', [`t${seed}-%`]);
      await all("DELETE FROM voice_provider_checks WHERE provider='plivo'");
      if (savedCheck) await insert('voice_provider_checks', savedCheck, 'provider');
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=$1', [owner]);
    } finally {
      await pool?.end();
    }
  });

  describe('who gets in', () => {
    it('only the worker reads and writes the two tables', async () => {
      for (const table of TABLES) {
        for (const role of ['app', 'auth', 'platform'] as const) expect(await code(as(role, `SELECT 1 FROM ${table}`, [], A)), `${role} ${table}`).toBe(DENIED);
        expect(await code(as('worker', `SELECT 1 FROM ${table}`))).toBe('ok');
      }
      expect(await code(as('app', 'DELETE FROM voice_webhook_receipts', [], A))).toBe(DENIED);
      expect(await code(as('worker', "DELETE FROM voice_provider_checks WHERE provider='plivo'"))).toBe(DENIED);
    });

    it('each function runs for its own roles only', async () => {
      const allowed = async (fn: string) => (await all(`SELECT r AS role FROM unnest(ARRAY['app','auth','platform','worker']) r
        WHERE has_function_privilege('bodhinox_' || r, $1, 'EXECUTE') ORDER BY 1`, [fn])).map((row) => row.role);
      expect(await allowed('crm_voice_line_for_provider(text,timestamptz)')).toEqual(['worker']);
      expect(await allowed('crm_ops_voice()')).toEqual(['platform', 'worker']);
      expect(await allowed('crm_platform_voice_summary()')).toEqual(['platform']);
      expect(await allowed('crm_platform_voice_problems(integer)')).toEqual(['platform']);
    });

    it('the read-only owner policies open metrics and events to nobody else', async () => {
      const policies = await all(`SELECT c.relname AS name, p.polcmd AS cmd, p.polroles = ARRAY[c.relowner] AS owner_only FROM pg_policy p
        JOIN pg_class c ON c.oid=p.polrelid WHERE p.polname IN ('voice_call_metrics_owner','voice_call_events_owner','voice_webhook_receipts_owner','voice_provider_checks_owner')`);
      const [{ bypass }] = await all(`SELECT r.rolsuper OR r.rolbypassrls AS bypass FROM pg_roles r JOIN pg_class c ON c.relowner=r.oid WHERE c.oid='voice_call_metrics'::regclass`);
      expect(policies).toHaveLength(bypass ? 0 : 4);
      for (const p of policies) expect(p).toMatchObject({ cmd: 'r', owner_only: true });
      const call = await callIn(B);
      await all('INSERT INTO voice_call_metrics(account_id, call_id) VALUES($1,$2)', [B, call]);
      for (const role of ['app', 'worker'] as const) {
        expect(await as(role, 'SELECT 1 FROM voice_call_metrics WHERE call_id=$1', [call], A)).toEqual([]);
        expect(await as(role, 'SELECT 1 FROM voice_call_metrics WHERE call_id=$1', [call], B)).toHaveLength(1);
      }
      expect(await as('worker', 'SELECT 1 FROM voice_calls WHERE id=$1', [call])).toEqual([]);
    });
  });

  it('a receipt is stored once, and a finished one cannot keep the caller', async () => {
    const row = receiptRow({ line_number: '918012345678', caller_number: '917012345678' });
    await insert('voice_webhook_receipts', row);
    expect(await code(insert('voice_webhook_receipts', { ...receiptRow(), dedupe_key: row.dedupe_key }))).toBe(UNIQUE);
    const update = (set: string) => code(all(`UPDATE voice_webhook_receipts SET ${set} WHERE dedupe_key=$1`, [row.dedupe_key]));
    expect(await update("outcome='matched'")).toBe(CHECK);
    expect(await update('processed_at=now()')).toBe(CHECK);
    expect(await update("outcome='matched', processed_at=now()")).toBe(CHECK);
    expect(await update("outcome='matched', processed_at=now(), caller_number=NULL")).toBe('ok');
    expect(await update("caller_number='917012345678'")).toBe(CHECK);
    for (const bad of [{ call_uuid: 'a b c d e f' }, { dedupe_key: 'x' }, { line_number: '+918012345678' }, { line_number: '08012345678' }, { caller_number: 'anonymous' },
      { source: 'guess' }, { direction: 'both' }, { duration_seconds: -1 }, { hangup_code: -1 }, { hangup_source: 'Error 1' }, { looks: 6 }, { outcome: 'lost' }]) {
      expect(await code(insert('voice_webhook_receipts', receiptRow(bad))), JSON.stringify(bad)).toBe(CHECK);
    }
    expect(await code(all("UPDATE voice_provider_checks SET last_error='HTTP 401 for 918012345678'"))).toBe(CHECK);
  });

  it('finds whose line a number was at the time of the call', async () => {
    const number = `9182000${seed.slice(-5)}`;
    const old = await lineIn(A, { phone_number: number, status: 'paused', created_at: ago(300), deleted_at: ago(100) });
    const now = await lineIn(B, { phone_number: number, status: 'pending', created_at: ago(90) });
    const at = (when: Date, phone = number) => as('worker', 'SELECT account_id::text, line_id::text, line_status FROM crm_voice_line_for_provider($1,$2)', [phone, when]);
    expect(await at(ago(200))).toEqual([{ account_id: A, line_id: old.id, line_status: 'removed' }]);
    // Removed before it ever took calls: no call to it is one we missed.
    await all("UPDATE voice_lines SET status='pending' WHERE id=$1", [old.id]);
    expect(await at(ago(200))).toEqual([{ account_id: A, line_id: old.id, line_status: 'pending' }]);
    expect(await at(ago(10))).toEqual([{ account_id: B, line_id: now.id, line_status: 'pending' }]);
    // Before it was ours, between the two, and another number.
    for (const nobody of [at(ago(400)), at(ago(95)), at(ago(10), '919999999999')]) expect(await nobody).toEqual([]);
    // Two owners at that time: both come back, and the caller must treat it as ambiguous.
    await all('UPDATE voice_lines SET created_at=$2 WHERE id=$1', [now.id, ago(150)]);
    expect(await at(ago(120))).toHaveLength(2);
  });

  describe('the confirmation rule', () => {
    const OUT = { direction: 'outbound', purpose: 'service' };
    const CASES: [string, Row, VoiceConfirmation][] = [
      ['a browser test', { channel: 'web_test' }, 'not_needed'],
      ['confirmed', { provider_confirmed_at: new Date() }, 'confirmed'],
      ['live', { status: 'ringing', started_at: ago(1), ended_at: null }, 'waiting'],
      ['just under 15 minutes ago', { started_at: ago(20), ended_at: ago(14.8) }, 'waiting'],
      ['just over 15 minutes ago', { started_at: ago(20), ended_at: ago(15.2) }, 'not_confirmed'],
      ['half an hour ago', {}, 'not_confirmed'],
      ['ca3-c: a call out that failed, often never dialled', { ...OUT, status: 'failed' }, 'waiting'],
      ['ca3-c: the same, confirmed', { ...OUT, status: 'failed', provider_confirmed_at: new Date() }, 'confirmed'],
      ['ca3-c: a call out that was answered', { ...OUT, status: 'completed', answered_at: ago(30.5) }, 'not_confirmed'],
      ['ca3-c: a call out that was answered and then failed', { ...OUT, status: 'failed', answered_at: ago(30.5) }, 'not_confirmed'],
      ['ca3-c: a call out that no word came for', { ...OUT, status: 'unknown' }, 'not_confirmed'],
      ['a call that came in and failed', { status: 'failed' }, 'not_confirmed'],
    ];
    const READ_TO: [string, () => Date | null][] = [['read to now', () => new Date()], ['read to before the ends', () => ago(33)],
      ['read past the end, but not for 5 minutes', () => ago(26)], ['never read', () => null]];
    it.each(READ_TO)(
      'the console and the alert agree with confirmation.ts: %s', async (_, to) => {
        await lineIn(A);
        const read = to();
        await readTo(read);
        const checkedTo = read && new Date(read.getTime() - 5 * 60_000);
        const before = { ops: await ops(), day: (await summary()).last_24h };
        const wanted: Counts = {}, suspicious: string[] = [];
        for (const [name, over] of CASES) {
          const id = await callIn(A, over);
          const row = await one('SELECT channel, direction, status, answered_at, ended_at, provider_confirmed_at FROM voice_calls WHERE id=$1', [id]);
          const state = voiceConfirmation(row as unknown as Parameters<typeof voiceConfirmation>[0], new Date(), checkedTo);
          if (read && read.getTime() > ago(1).getTime()) expect(state, name).toBe(CASES.find((c) => c[0] === name)![2]);
          wanted[state] = (wanted[state] ?? 0) + 1;
          if (state === 'not_confirmed') suspicious.push(id);
        }
        const day = delta(before.day, (await summary()).last_24h);
        for (const state of ['confirmed', 'not_confirmed', 'cannot_check']) expect(day[state] ?? 0, state).toBe(wanted[state] ?? 0);
        expect(delta(before.ops, await ops()).unconfirmed_1h ?? 0).toBe(suspicious.length);
        const listed = (await problems()).filter((p) => p.account_id === A && p.kind === 'not_confirmed').map((p) => p.call_id);
        expect(listed.sort()).toEqual(suspicious.sort());
      });
  });

  describe('crm_ops_voice', () => {
    it('counts active lines and tells how old the records are', async () => {
      const before = await ops();
      const { id } = await lineIn(A);
      await lineIn(A, { status: 'paused' });
      await lineIn(B, { deleted_at: new Date() });
      expect((await ops()).active_lines).toBe(before.active_lines! + 1);
      await all("UPDATE voice_lines SET status='paused' WHERE id=$1", [id]);
      expect((await ops()).active_lines).toBe(before.active_lines);
      await readTo(ago(20));
      expect((await ops()).read_to_age_s).toBeGreaterThan(1190);
      expect((await ops()).read_to_age_s).toBeLessThan(1260);
      await readTo(null);
      expect((await ops()).read_to_age_s).toBeNull();
      await all('DELETE FROM voice_provider_checks');
      expect((await ops()).read_to_age_s).toBeNull();
    });

    it('unconfirmed: only a phone call that became so in the last hour', async () => {
      const before = await ops();
      await lineIn(A);
      await callIn(A, { started_at: ago(80), ended_at: ago(76) });
      await callIn(A, { provider_confirmed_at: new Date() });
      await callIn(A, { channel: 'web_test' });
      expect((await ops()).unconfirmed_1h).toBe(before.unconfirmed_1h);
      await callIn(A, { started_at: ago(80), ended_at: ago(74) });
      expect((await ops()).unconfirmed_1h).toBe(before.unconfirmed_1h! + 1);
    });

    it('unseen and blocked calls count once, also when a webhook and a record both came', async () => {
      const line_id = (await lineIn(A)).id;
      const before = await ops();
      await receiptIn(finished('unseen', { row_expected: false }));
      await receiptIn(finished('unseen', { row_expected: null }));
      await receiptIn(finished('matched', { row_expected: true }));
      await receiptIn(finished('unseen', { row_expected: true, received_at: ago(90), processed_at: ago(61) }));
      await receiptIn({ line_id, hangup_code: 4590, received_at: ago(61) });
      // The same code on a number that is no line of ours.
      await receiptIn(finished('no_line', { hangup_code: 4590 }));
      await receiptIn(finished('outbound', { hangup_code: 4590, direction: 'outbound' }));
      expect(delta(before, await ops(), ['read_to_age_s'])).toEqual({});
      const call_uuid = `t${seed}-${randomUUID()}`;
      for (const source of ['webhook', 'record']) await receiptIn(finished('unseen', { source, call_uuid, line_id, row_expected: true, hangup_code: 4590 }));
      expect(delta(before, await ops(), ['read_to_age_s'])).toEqual({ unseen_1h: 1, india_block_1h: 1 });
    });

    it('busy counts callers, never a browser test; the page counts a busy workspace too', async () => {
      await lineIn(A);
      const before = { ops: await ops(), day: (await summary()).last_24h };
      const refused = (channel: string, end_reason: string) => callIn(A, { channel, end_reason, started_at: ago(5), ended_at: ago(5) });
      await refused('web_test', 'platform_busy');
      expect(delta(before.ops, await ops(), ['read_to_age_s'])).toEqual({});
      expect((await summary()).last_24h.busy).toBe(before.day.busy);
      await refused('pstn', 'platform_busy');
      await refused('pstn', 'workspace_busy');
      expect(delta(before.ops, await ops(), ['read_to_age_s'])).toEqual({ busy_1h: 1 });
      expect((await summary()).last_24h.busy).toBe(before.day.busy + 2);
    });

    it('stuck: 5 minutes after the sweep should have closed the call, browser tests of a workspace without a line included', async () => {
      const before = await ops();
      const live = (status: string, seconds: number, over: Row = {}) => callIn(B, { status, channel: 'web_test', ended_at: null, started_at: ago(seconds / 60),
        ...(status === 'in_progress' ? { answered_at: ago(seconds / 60) } : {}), ...over });
      await live('ringing', 380);
      await live('dialing', 470);
      await live('in_progress', 890);
      expect((await ops()).stuck).toBe(before.stuck);
      await live('ringing', 400);
      await live('dialing', 490);
      await live('in_progress', 910);
      expect((await ops()).stuck).toBe(before.stuck! + 3);
    });
  });

  describe('Voice health', () => {
    it('counts lines, live calls, results and what the phone company said, in both windows', async () => {
      const before = await summary();
      const line = await lineIn(A);
      await lineIn(A, { status: 'pending' });
      await lineIn(B, { status: 'paused' });
      const old = { started_at: ago(3 * 1440), ended_at: ago(3 * 1440 - 1) };
      await callIn(A, { status: 'completed', started_at: ago(40), answered_at: ago(39), ended_at: ago(30), provider_confirmed_at: new Date() });
      await callIn(A, { status: 'unknown', ...old });
      await callIn(B, { status: 'failed', ...old, channel: 'web_test' });
      await callIn(B, { status: 'missed', started_at: ago(8 * 1440), ended_at: ago(8 * 1440 - 1) });
      await callIn(A, { status: 'ringing', started_at: ago(0.5), ended_at: null });
      const settled = await callIn(A, { status: 'completed', started_at: ago(50), answered_at: ago(50), ended_at: ago(45), provider_confirmed_at: new Date() });
      const event = (key: string, source: string, applied: boolean) => all(`INSERT INTO voice_call_events(account_id,call_id,event_key,kind,source,applied,occurred_at)
        VALUES($1,$2,$3,'ended',$4,$5,now())`, [A, settled, key, source, applied]);
      await event('sweep:timeout:1', 'sweep', true);
      await event('plivo:x:ended', 'provider', false);
      expect((await summary()).last_24h.settled_late).toBe(before.last_24h.settled_late);
      await event('plivo:y:ended', 'provider', true);
      await receiptIn(finished('unseen', { row_expected: true, line_id: line.id }));
      await receiptIn(finished('unseen', { row_expected: false, line_id: line.id }));
      for (const outcome of ['ambiguous', 'disagrees', 'duration_gap']) await receiptIn(finished(outcome, { line_id: line.id }));
      await receiptIn(finished('matched', { line_id: line.id, hangup_code: 4590, initiated_at: ago(2 * 1440), ended_at: ago(2 * 1440 - 1), received_at: ago(2 * 1440 - 2) }));
      await receiptIn(finished('no_line', { hangup_code: 4590 }));
      await receiptIn({ source: 'webhook' });

      const after = await summary();
      expect(delta(before.lines, after.lines)).toEqual({ active: 1, pending: 1, paused: 1 });
      expect(Number(after.live_calls) - Number(before.live_calls)).toBe(1);
      const day = { completed: 2, confirmed: 2, settled_late: 1, unseen_expected: 1, unseen_other: 1, ambiguous: 1, disagrees: 1, duration_gap: 1 };
      expect(delta(before.last_24h, after.last_24h)).toEqual(day);
      expect(delta(before.last_7d, after.last_7d)).toEqual({ ...day, unknown: 1, failed: 1, not_confirmed: 1, india_block: 1 });
      expect(Date.parse(after.last_webhook_at as string)).toBeGreaterThan(ago(5).getTime());
      expect(Date.parse(after.read_to as string)).toBeGreaterThan(ago(5).getTime());
    });

    it('says "never" while nothing was read', async () => {
      await all('DELETE FROM voice_provider_checks');
      expect(await summary()).toMatchObject({ read_to: null, last_ok_at: null, last_error: null, last_error_at: null });
    });

    it('takes the middle reply time over the answered phone calls of all workspaces', async () => {
      // Five calls of this test outweigh none or a few of others only when the table has no others.
      const had = Number((await summary()).reply_7d.calls);
      const timed = async (account: string, p50: number | null, p95: number | null, over: Row = {}) => {
        const id = await callIn(account, { status: 'completed', answered_at: ago(30.5), ...over });
        await all('INSERT INTO voice_call_metrics(account_id,call_id,reply_p50_ms,reply_p95_ms) VALUES($1,$2,$3,$4)', [account, id, p50, p95]);
      };
      await timed(A, 600, 900);
      await timed(B, 800, 1500);
      await timed(B, 2000, 9000);
      await timed(A, null, null);
      await timed(A, 1, 1, { channel: 'web_test' });
      await timed(A, 1, 1, { status: 'missed', answered_at: null });
      await timed(A, 1, 1, { started_at: ago(8 * 1440), answered_at: ago(8 * 1440), ended_at: ago(8 * 1440 - 1) });
      const { reply_7d } = await summary();
      expect(reply_7d.calls).toBe(had + 3);
      if (!had) expect(reply_7d).toEqual({ calls: 3, p50_ms: 800, p95_ms: 1500 });
    });

    it('lists problems newest first, with ids and codes and nothing private', async () => {
      const line = await lineIn(A), caller = '917055500001', words = `private words ${seed}`;
      const unknown = await callIn(A, { status: 'unknown', started_at: ago(12), ended_at: ago(10), remote_phone: caller });
      await all("INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content) VALUES($1,$2,0,'caller',$3)", [A, unknown, words]);
      const busy = await callIn(B, { end_reason: 'platform_busy', started_at: ago(9), ended_at: ago(9) });
      const answered = await callIn(A, { status: 'missed', started_at: ago(8), ended_at: ago(7), provider_confirmed_at: new Date() });
      const report = { line_number: line.number, line_id: line.id };
      const seen = `t${seed}-seen-0000`, lost = `t${seed}-lost-0000`;
      for (const source of ['webhook', 'record']) await receiptIn(finished('disagrees', { ...report, source, call_uuid: seen, call_id: answered,
        initiated_at: ago(8), answered_at: ago(8), ended_at: ago(7), hangup_code: 4590, row_expected: true }));
      await receiptIn(finished('unseen', { ...report, call_uuid: lost, initiated_at: ago(6), ended_at: ago(5), hangup_code: 3000, row_expected: false }));
      await receiptIn({ line_number: line.number, caller_number: caller });
      const other = `t${seed}-other-000`;
      await receiptIn(finished('no_line', { call_uuid: other, hangup_code: 4590 }));
      const listed = await problems(), rows = listed.filter((p) => p.account_id === A || p.account_id === B);
      expect(listed.filter((p) => p.call_uuid === other)).toEqual([]);
      expect(rows.map(({ at, account_name, ...rest }) => { expect(at).toBeInstanceOf(Date); expect(account_name).toMatch(/^Line status [AB]$/); return rest; })).toEqual([
        { account_id: A, kind: 'unseen', provider_code: 3000, call_status: null, call_id: null, call_uuid: lost, answered: false, row_expected: false },
        { account_id: A, kind: 'disagrees', provider_code: 4590, call_status: 'missed', call_id: answered, call_uuid: seen, answered: true, row_expected: true },
        { account_id: A, kind: 'india_block', provider_code: 4590, call_status: 'missed', call_id: answered, call_uuid: seen, answered: true, row_expected: true },
        { account_id: B, kind: 'busy', provider_code: null, call_status: 'missed', call_id: busy, call_uuid: null, answered: null, row_expected: null },
        { account_id: A, kind: 'unknown', provider_code: null, call_status: 'unknown', call_id: unknown, call_uuid: null, answered: null, row_expected: null },
      ]);
      const shown = JSON.stringify([rows, await summary(), await ops()]);
      for (const secret of [caller, line.number, words]) expect(shown).not.toContain(secret);
    });

    it('never shows a call of another workspace under a report, and at most 100 rows', async () => {
      const line = await lineIn(A), foreign = await callIn(B, { status: 'completed', answered_at: ago(30.5), provider_confirmed_at: new Date() });
      await receiptIn(finished('disagrees', { line_id: line.id, call_id: foreign }));
      expect((await problems()).filter((p) => p.account_id === A)).toMatchObject([{ kind: 'disagrees', call_id: null, call_status: null }]);
      for (let i = 0; i < 101; i += 1) await receiptIn(finished('unseen', { line_id: line.id }));
      expect(await problems(1000)).toHaveLength(100);
      expect(await problems(null)).toHaveLength(100);
      expect(await problems(0)).toHaveLength(1);
    });
  });
});
