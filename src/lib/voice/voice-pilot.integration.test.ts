// ca3-f: the check of a call and the pilot's figures for the console on a real PostgreSQL (prisma/migrations/20270421100900_voice_pilot): who in a
// workspace may write what, that a check stays with its own call and workspace and goes with them, and that known calls give known sums. The numbers
// are invented. Runs only against an isolated *test* database.
import { randomBytes, randomUUID } from 'node:crypto';
import type { QueryResult } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { sweepVoiceData } from './retention';

type Row = Record<string, unknown>;
type Role = 'app' | 'auth' | 'worker' | 'platform';
type Member = 'owner' | 'admin' | 'agent' | 'viewer';
const DENIED = '42501', FK = '23503', UNIQUE = '23505', CHECK = '23514', REFUSED = '22023', MISSING = '23502';
const NUMBER = '919000012345', OTHER = '919811100022';
const FOUND = { opening_ok: true, task: 'done', asked: 4, captured: 3, written: 2, written_right: 1, opt_out: 'none' };
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const insert = (table: string, row: Row): [string, unknown[]] =>
  [`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row)];

/** Runs as a constrained role inside one workspace, as withTenant does; row security applies. Commits unless it throws. */
async function run(role: Role, t: TenantFixture | null, sql: string, params: unknown[] = [], member: Member = 'agent'): Promise<QueryResult> {
  const db = await fixtureOwnerPool().connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.account_role',$3,true)",
      role === 'app' && t ? [t.accountId, t.users[member].userId, member] : [t?.accountId ?? '', '', '']);
    await db.query(`SET LOCAL ROLE bodhinox_${role}`);
    const result = await db.query(sql, params);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}
/** The PostgreSQL error code, or the number of rows the statement touched. */
const outcome = (promise: Promise<QueryResult>) => promise.then((r) => r.rowCount, (error: { code?: string }) => error.code ?? String(error));

describe.skipIf(!fixtureDatabaseUrls())('Checked calls and the pilot figures on PostgreSQL (ca3-f)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const both = () => [a.accountId, b.accountId];
  /** An answered phone call that the phone company confirmed, `days` ago. */
  const newCall = async (t: TenantFixture, days = 1, over: Row = {}) => {
    const at = new Date(Date.now() - days * 86_400_000);
    const [sql, values] = insert('voice_calls', { account_id: t.accountId, channel: 'pstn', direction: 'inbound', status: 'completed', livekit_call_id: randomUUID(), max_call_seconds: 300,
      language: 'hi-IN', started_at: at, answered_at: at, ended_at: at, provider_confirmed_at: at, remote_phone: NUMBER, ...over });
    return (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;
  };
  const check = (t: TenantFixture, call_id: string, over: Row = {}, member: Member = 'agent') =>
    outcome(run('app', t, ...insert('voice_call_checks', { call_id, ...FOUND, checked_by: t.users[member].userId, ...over }), member));
  const checks = (t: TenantFixture) => q('SELECT * FROM voice_call_checks WHERE account_id=$1 ORDER BY checked_at', [t.accountId]);

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voicepilot' })); }, 60_000);
  afterEach(async () => {
    await q('DELETE FROM voice_webhook_receipts WHERE call_id IN (SELECT id FROM voice_calls WHERE account_id=ANY($1))', [both()]);
    for (const table of ['voice_dnc_entries', 'voice_complaints', 'voice_calls']) await q(`DELETE FROM ${table} WHERE account_id=ANY($1)`, [both()]);
  });
  afterAll(async () => {
    if (a) await cleanupTenants(both());
    await closeFixture();
    await disconnectDatabases();
  });

  it('an agent and higher write a check in their own name, everyone in the workspace reads it, and nobody deletes it', async () => {
    const [first, second, third] = [await newCall(a), await newCall(a), await newCall(a)];
    expect(await check(a, first, {}, 'viewer')).toBe(DENIED);
    for (const checked_by of [a.users.owner.userId, b.users.agent.userId]) expect(await check(a, first, { checked_by })).toBe(DENIED);
    for (const over of [{ checked_at: new Date() }, { account_id: a.accountId }]) expect(await check(a, first, over), JSON.stringify(over)).toBe(DENIED);
    expect([await check(a, first), await check(a, second, {}, 'admin'), await check(a, third, {}, 'owner')]).toEqual([1, 1, 1]);
    expect(await check(a, first)).toBe(UNIQUE);
    // No column for a word, a number or a contact.
    expect((await checks(a))[0]).toEqual({ account_id: a.accountId, call_id: first, ...FOUND, checked_by: a.users.agent.userId, checked_at: expect.any(Date) });
    for (const member of ['owner', 'admin', 'agent', 'viewer'] as const) expect((await run('app', a, 'SELECT 1 FROM voice_call_checks', [], member)).rowCount, member).toBe(3);
    expect(await outcome(run('app', a, 'DELETE FROM voice_call_checks', [], 'owner'))).toBe(DENIED);
    for (const role of ['auth', 'worker', 'platform'] as const) for (const sql of ['SELECT 1 FROM voice_call_checks', 'UPDATE voice_call_checks SET asked=5', 'DELETE FROM voice_call_checks'])
      expect(await outcome(run(role, a, sql)), `${role} ${sql}`).toBe(DENIED);
  });

  it('a correction names the person who made it, at the time of the database, and never moves to another call', async () => {
    const call = await newCall(a), other = await newCall(a);
    expect(await check(a, call)).toBe(1);
    await q("ALTER TABLE voice_call_checks DISABLE TRIGGER voice_call_checks_guard").then(() => q("UPDATE voice_call_checks SET checked_at='2020-01-01' WHERE call_id=$1", [call]))
      .finally(() => q('ALTER TABLE voice_call_checks ENABLE TRIGGER voice_call_checks_guard'));
    const set = (what: string, member: Member) => outcome(run('app', a, `UPDATE voice_call_checks SET ${what}`, [], member));
    expect(await set('asked=5, checked_by=app_user_id()', 'viewer')).toBe(0);
    // The first person's name on somebody else's figures.
    expect(await set('asked=5', 'admin')).toBe(DENIED);
    for (const what of ['checked_at=now()', `call_id='${other}'`, `account_id='${b.accountId}'`]) expect(await set(what, 'owner'), what).toBe(DENIED);
    // As the sheet saves it: the same statement the first time and later.
    const [sql, values] = insert('voice_call_checks', { call_id: call, ...FOUND, task: 'not_done', opt_out: 'missed', checked_by: a.users.admin.userId });
    const save = `${sql} ON CONFLICT (account_id, call_id) DO UPDATE SET task=EXCLUDED.task, opt_out=EXCLUDED.opt_out, checked_by=EXCLUDED.checked_by`;
    expect(await outcome(run('app', a, save, values, 'admin'))).toBe(1);
    expect(await checks(a)).toEqual([{ account_id: a.accountId, call_id: call, ...FOUND, task: 'not_done', opt_out: 'missed', checked_by: a.users.admin.userId, checked_at: expect.any(Date) }]);
    expect(await q("SELECT 1 FROM voice_call_checks WHERE call_id=$1 AND checked_at > now() - interval '5 minutes'", [call])).toHaveLength(1);
    // For the owner of the table neither.
    for (const what of [`call_id='${other}'`, `account_id='${b.accountId}'`]) expect(await outcome(fixtureOwnerPool().query(`UPDATE voice_call_checks SET ${what} WHERE call_id=$1`, [call])), what).toBe(REFUSED);
  });

  it('takes only its codes and counts within bounds', async () => {
    const call = await newCall(a);
    const wrong: Row[] = [{ task: 'maybe' }, { opt_out: 'yes' }, { asked: 21 }, { captured: -1 }, { asked: 2, captured: 3 }, { written: 21 }, { written_right: -1 }, { written: 1, written_right: 2 }];
    for (const over of wrong) expect(await check(a, call, over), JSON.stringify(over)).toBe(CHECK);
    for (const column of Object.keys(FOUND)) expect(await check(a, call, { [column]: null }), column).toBe(MISSING);
    expect(await check(a, call, { asked: 20, captured: 20, written: 20, written_right: 20 })).toBe(1);
    expect(await outcome(run('app', a, 'UPDATE voice_call_checks SET asked=19, checked_by=app_user_id()'))).toBe(CHECK);
    expect(await check(a, await newCall(a), { task: 'none', opt_out: 'honoured', asked: 0, captured: 0, written: 0, written_right: 0 })).toBe(1);
  });

  it('another workspace reads, writes and corrects nothing, and cannot check a call that is not its own', async () => {
    const call = await newCall(a), unchecked = await newCall(a);
    expect(await check(a, call)).toBe(1);
    const before = await checks(a);
    expect((await run('app', b, 'SELECT * FROM voice_call_checks', [], 'owner')).rows).toEqual([]);
    // Without a WHERE no row has to be read first.
    expect(await outcome(run('app', b, 'UPDATE voice_call_checks SET asked=9, checked_by=app_user_id()', [], 'owner'))).toBe(0);
    for (const id of [call, unchecked, randomUUID()]) expect(await check(b, id, {}, 'owner')).toBe(FK);
    // Nor when it names the other workspace, nor without one.
    expect(await check(b, unchecked, { account_id: a.accountId }, 'owner')).toBe(DENIED);
    expect(await outcome(run('app', null, 'UPDATE voice_call_checks SET asked=9'))).toBe(0);
    expect(await outcome(run('app', null, ...insert('voice_call_checks', { call_id: unchecked, ...FOUND, checked_by: a.users.agent.userId })))).toBe(DENIED);
    // The key itself refuses it, for every role.
    expect(await outcome(fixtureOwnerPool().query(...insert('voice_call_checks', { account_id: b.accountId, call_id: call, ...FOUND, checked_by: b.users.agent.userId })))).toBe(FK);
    expect(await checks(a)).toEqual(before);
  });

  it('stays when the words of its call are cleared, and goes with a deleted call and with an erased contact', async () => {
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Pilot test') RETURNING id::text", [a.accountId, a.users.owner.userId, OTHER]);
    const old = await newCall(a, 400), gone = await newCall(a), theirs = await newCall(a, 1, { contact_id: contact.id, remote_phone: null });
    await q("INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content) VALUES($1,$2,0,'caller','Invented words')", [a.accountId, old]);
    for (const call of [old, gone, theirs]) expect(await check(a, call)).toBe(1);
    const left = async () => (await checks(a)).map((row) => row.call_id);
    expect(await sweepVoiceData(a.accountId)).toBeGreaterThan(0);
    expect(await q('SELECT 1 FROM voice_call_turns WHERE call_id=$1', [old])).toEqual([]);
    expect(await left()).toEqual([old, gone, theirs]);
    expect(await outcome(run('worker', a, 'DELETE FROM voice_calls WHERE id=$1', [gone]))).toBe(1);
    expect(await left()).toEqual([old, theirs]);
    expect(await runContactErasure(a.accountId, { contactId: contact.id }, randomUUID())).toMatchObject({ contacts: 1, voiceCalls: 1 });
    expect(await left()).toEqual([old]);
  });

  it('a purge takes the checks with the workspace', async () => {
    const account = randomUUID(), c = { ...a, accountId: account };
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Pilot C',$2)", [account, a.users.owner.userId]);
    expect(await check(c, await newCall(c), {}, 'owner')).toBe(1);
    await q("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now()-interval '31 days',now()-interval '1 day')", [account]);
    expect((await run('worker', c, "SELECT crm_workspace_purge_finish($1,'{}'::jsonb,0) AS refused", [account])).rows).toEqual([{ refused: null }]);
    for (const table of ['accounts WHERE id', 'voice_calls WHERE account_id', 'voice_call_checks WHERE account_id']) expect(await q(`SELECT 1 FROM ${table}=$1`, [account]), table).toEqual([]);
    await q('DELETE FROM workspace_purges WHERE account_id=$1', [account]);
  });

  describe('the figures for the console', () => {
    const figures = async (days: number) => (await run('platform', null, 'SELECT * FROM crm_platform_voice_pilot($1)', [days])).rows.filter((row) => both().includes(row.account_id));
    const mine = async (days: number, t = a) => (await figures(days)).find((row) => row.account_id === t.accountId);
    const metrics = (t: TenantFixture, call_id: string, reply_p50_ms: number | null, reply_p95_ms: number) => q(...insert('voice_call_metrics', { account_id: t.accountId, call_id, reply_p50_ms, reply_p95_ms }));
    const receipt = (call_id: string, call_uuid: string, source: string, duration_seconds: number) => q(...insert('voice_webhook_receipts',
      { source, dedupe_key: randomBytes(32).toString('hex'), call_uuid, direction: 'inbound', initiated_at: new Date(), ended_at: new Date(), duration_seconds, call_id }));
    const wish = (source: string, phone_number: string, over: Row = {}) => q(...insert('voice_dnc_entries', { account_id: a.accountId, phone_number, source, ...over }));
    const complaint = (source: string, over: Row = {}) => q(...insert('voice_complaints', { account_id: a.accountId, kind: 'unwanted_call', source, ...over }));
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
    const NOTHING = { delay_calls: 0, delay_p50_ms: null, delay_p95_ms: null, timed_calls: 0, provider_calls: 0, both_calls: 0, our_seconds: 0, provider_seconds: 0, checks: 0, opening_ok: 0,
      task_done: 0, task_not_done: 0, asked: 0, captured: 0, written: 0, written_right: 0, opt_out_honoured: 0, opt_out_missed: 0, opt_outs_voice: 0, opt_outs_key: 0 };

    it('runs for the platform role only, and for 7, 14 or 28 days only', async () => {
      for (const role of ['app', 'auth', 'worker'] as const) expect(await outcome(run(role, a, 'SELECT * FROM crm_platform_voice_pilot(7)', [], 'owner')), role).toBe(DENIED);
      for (const days of [null, -7, 0, 1, 8, 30, 365])
        await expect(run('platform', null, 'SELECT * FROM crm_platform_voice_pilot($1)', [days]), String(days)).rejects.toMatchObject({ code: REFUSED, message: 'invalid_days' });
      expect(await q(`SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config, ARRAY(SELECT r FROM unnest(ARRAY['app','auth','worker','platform']) r
          WHERE has_function_privilege('bodhinox_' || r, p.oid, 'EXECUTE')) AS roles, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
        FROM pg_proc p WHERE p.proname IN ('crm_platform_voice_pilot','voice_call_checks_guard') ORDER BY 1`)).toEqual([
        { name: 'crm_platform_voice_pilot', definer: true, config: ['search_path=public, pg_temp'], roles: ['platform'], everyone: false },
        { name: 'voice_call_checks_guard', definer: false, config: ['search_path=public, pg_temp'], roles: [], everyone: false }]);
      expect(await figures(28)).toEqual([]);
    });

    it('known calls give known sums, per language and per workspace, and no call or wish counts twice', async () => {
      const first = await newCall(a, 1, { duration_seconds: 100 }), second = await newCall(a, 2, { duration_seconds: 60 }), third = await newCall(a, 6.9);
      const telugu = await newCall(a, 10, { language: 'te-IN', duration_seconds: 50 }), silent = await newCall(a, 20, { language: null, duration_seconds: 5 });
      await metrics(a, first, 800, 1500); await metrics(a, second, 1000, 1900); await metrics(a, third, 1400, 3000);
      // Without the middle there is no reply time to count, so its p95 alone is none either.
      await metrics(a, telugu, null, 9000);
      // The webhook and the record of one call are one report. Our own note of a removed call is none.
      for (const source of ['webhook', 'record']) await receipt(first, 'pilot-call-0001', source, 95);
      await receipt(second, 'pilot-call-0002', 'record', 61);
      await receipt(third, 'pilot-call-0003', 'webhook', 30);
      await receipt(telugu, telugu, 'record', 999);
      await check(a, first);
      await check(a, second, { opening_ok: false, task: 'not_done', asked: 3, captured: 3, written: 1, written_right: 1, opt_out: 'honoured' }, 'owner');
      await check(a, third, { task: 'none', asked: 0, captured: 0, written: 0, written_right: 0, opt_out: 'missed' });
      await check(a, telugu, { asked: 6, captured: 5 });
      // Not counted, whatever stands at them: a browser test, a missed call, one the phone company did not confirm, one before the longest period.
      const test = await newCall(a, 1, { channel: 'web_test', language: 'te-IN', duration_seconds: 999 }), missed = await newCall(a, 1, { status: 'missed', answered_at: null });
      const unconfirmed = await newCall(a, 1, { provider_confirmed_at: null, duration_seconds: 999 }), before = await newCall(a, 28.1, { duration_seconds: 999 });
      for (const call of [test, missed, unconfirmed, before]) { await check(a, call); await metrics(a, call, 9000, 9000); }
      // Two wishes in one call: taken off the list in between.
      await wish('voice', NUMBER, { call_id: second, removed_at: new Date() });
      await wish('key', NUMBER, { call_id: second });
      await wish('key', '919000000001', { call_id: unconfirmed });
      await wish('voice', '919000000002');
      await wish('voice', '919000000003', { erased_at: new Date() });
      await wish('voice', '919000000004', { created_at: ago(29) });
      await wish('staff', '919000000005', { call_id: first });
      await wish('complaint', '919000000006');
      await complaint('operator'); await complaint('operator', { call_id: first, closed_at: new Date(), result: 'not_ours' }); await complaint('authority', { by_staff: true, created_at: ago(10) });
      await complaint('caller'); await complaint('other'); await complaint('operator', { created_at: ago(29) });
      const english = [await newCall(b, 1, { language: 'en-IN', duration_seconds: 10 }), await newCall(b, 1, { language: 'en-IN', duration_seconds: 11 })];
      await metrics(b, english[0], 900, 2000); await metrics(b, english[1], 1002, 2100);

      const hindi = { language: 'hi-IN', calls: 3, delay_calls: 3, delay_p50_ms: 1000, delay_p95_ms: 1900, timed_calls: 2, provider_calls: 3, both_calls: 2, our_seconds: 160, provider_seconds: 156,
        checks: 3, opening_ok: 2, task_done: 1, task_not_done: 1, asked: 7, captured: 6, written: 3, written_right: 2, opt_out_honoured: 1, opt_out_missed: 1, opt_outs_voice: 1, opt_outs_key: 1 };
      const te = { ...NOTHING, language: 'te-IN', calls: 1, timed_calls: 1, checks: 1, opening_ok: 1, task_done: 1, asked: 6, captured: 5, written: 2, written_right: 1 };
      const none = { ...NOTHING, language: null, calls: 1, timed_calls: 1 };
      const workspace = { account_id: a.accountId, account_name: expect.any(String), complaints_operator: '2', complaints_authority: '0', opt_outs_voice_other: '2', opt_outs_key_other: '1' };
      expect(await mine(7)).toEqual({ ...workspace, languages: [hindi] });
      expect(await mine(14)).toEqual({ ...workspace, complaints_authority: '1', languages: [hindi, te] });
      expect(await mine(28)).toEqual({ ...workspace, complaints_authority: '1', languages: [hindi, te, none] });
      expect(await mine(7, b)).toEqual({ account_id: b.accountId, account_name: expect.any(String), complaints_operator: '0', complaints_authority: '0', opt_outs_voice_other: '0', opt_outs_key_other: '0',
        languages: [{ ...NOTHING, language: 'en-IN', calls: 2, delay_calls: 2, delay_p50_ms: 951, delay_p95_ms: 2050, timed_calls: 2 }] });
      const said = JSON.stringify(await figures(28));
      for (const secret of [NUMBER, first, silent, 'pilot-call', a.users.agent.userId]) expect(said).not.toContain(secret);

      // The call goes: its check and seconds too, and its wishes have no language any more.
      await run('worker', a, 'DELETE FROM voice_calls WHERE id=$1', [second]);
      expect(await mine(7)).toMatchObject({ opt_outs_voice_other: '3', opt_outs_key_other: '2', languages: [{ calls: 2, checks: 2, our_seconds: 100, provider_seconds: 95, opt_outs_voice: 0, opt_outs_key: 0 }] });
    });

    it('compares the seconds of the calls with both lengths only', async () => {
      const calls = async (ours: (number | null)[], theirs: (number | null)[]) => {
        for (const [i, duration_seconds] of ours.entries()) {
          const id = await newCall(a, 1, { duration_seconds });
          if (theirs[i] !== null) await receipt(id, `pilot-both-${randomUUID().slice(0, 8)}`, 'record', theirs[i]);
        }
      };
      // One lost report of our service in 25 equal calls is a missing length, not 4% difference.
      await calls([null, ...Array(24).fill(100)], Array(25).fill(100));
      expect((await mine(7))!.languages).toMatchObject([{ calls: 25, timed_calls: 24, provider_calls: 25, both_calls: 24, our_seconds: 2400, provider_seconds: 2400 }]);
      // One missing on each side, in different calls: their sums would be equal, and nothing was compared.
      await calls([null, 70], [70, null]);
      expect((await mine(7))!.languages).toMatchObject([{ calls: 27, timed_calls: 25, provider_calls: 26, both_calls: 24, our_seconds: 2400, provider_seconds: 2400 }]);
    });

    it('shows a workspace that has only a complaint or only a wish, and none for what is not a figure', async () => {
      await wish('staff', OTHER);
      await complaint('caller');
      expect(await figures(28)).toEqual([]);
      await complaint('authority');
      expect(await mine(7)).toMatchObject({ complaints_authority: '1', opt_outs_voice_other: '0', languages: [] });
      await q('DELETE FROM voice_complaints WHERE account_id=$1', [a.accountId]);
      await wish('key', NUMBER);
      expect(await mine(7)).toMatchObject({ complaints_authority: '0', opt_outs_key_other: '1', languages: [] });
    });
  });
});
