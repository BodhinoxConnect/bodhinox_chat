// The console's complaints about AI calls on a real PostgreSQL (ca3-d1, prisma/migrations/20270421100800_voice_complaint_functions), through the real
// routes with real sessions: who gets in, what stays on the do-not-call list whatever the workspace does, that a phone number comes out nowhere,
// and that two at once never lose a number. The numbers are invented. Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as complaintsGET, POST as complaintsPOST } from '@/app/api/platform/voice/complaints/route';
import { POST as closePOST } from '@/app/api/platform/voice/complaints/[id]/close/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { rateLimitStorageKey } from '@/lib/rate-limit';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import type { PlatformVoiceComplaints } from '@/types/platform';

const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;
type Row = Record<string, unknown>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const REASON = 'Written by a database test', COMPLAINTS = '/api/platform/voice/complaints', NUMBER = '919000012345', TYPED = '+91 90000 12345', STAFF = 'staff@example.test';
const FUNCTIONS = ['crm_platform_voice_complaint_add', 'crm_platform_voice_complaint_close', 'crm_platform_voice_complaints', 'crm_platform_voice_dnc_remove'];

/** Runs `work` in one transaction as a constrained role, as withTenant does; row security applies. Commits unless it throws. */
async function as<T>(role: 'app' | 'auth' | 'worker' | 'platform', settings: { account?: string; user?: string; member?: string }, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await fixtureOwnerPool().connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.account_role',$3,true)", [settings.account ?? '', settings.user ?? '', settings.member ?? '']);
    await db.query(`SET LOCAL ROLE bodhinox_${role}`);
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}

describe.skipIf(!fixtureDatabaseUrls() || !platformUrl)('Console: complaints about AI calls on PostgreSQL (ca3-d1)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  /** boss: an owner of the console; the next two are in the staff list; stranger: nobody there. */
  let boss: FixtureUser, billing: FixtureUser, support: FixtureUser, stranger: FixtureUser;
  const people = () => [boss, billing, support, stranger], both = () => [a.accountId, b.accountId];
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
  const send = async (body: object, user = support, options = {}) => answer(await complaintsPOST(await signedRequest(user, 'POST', COMPLAINTS, { reason: REASON, ...body }, options)));
  const record = (t: TenantFixture, over: object = {}, user = support) => send({ action: 'record', accountId: t.accountId, kind: 'unwanted_call', source: 'operator', phone: TYPED, ...over }, user);
  const allow = (t: TenantFixture, over: object = {}, user = support) => send({ action: 'allow_number', accountId: t.accountId, phone: TYPED, ...over }, user);
  const close = async (t: TenantFixture, id: string, over: object = {}, user = support, options = {}) =>
    answer(await closePOST(await signedRequest(user, 'POST', `${COMPLAINTS}/${id}/close`, { accountId: t.accountId, result: 'solved', reason: REASON, ...over }, options), { params: Promise.resolve({ id }) }));
  const read = async (query = '', user = support) => await (await complaintsGET(await signedRequest(user, 'GET', COMPLAINTS + query))).json() as PlatformVoiceComplaints;
  const mine = async (query = '') => (await read(query)).items.filter((c) => both().includes(c.accountId));

  const newCall = async (t: TenantFixture) => (await q<{ id: string }>(`INSERT INTO voice_calls(account_id,channel,direction,status,livekit_call_id,max_call_seconds,ended_at,remote_phone)
    VALUES($1,'pstn','inbound','missed',$2,300,now(),$3) RETURNING id::text`, [t.accountId, randomUUID(), NUMBER]))[0].id;
  const HEARD = "INSERT INTO voice_dnc_entries(phone_number,source,call_id) VALUES($1,'voice',$2) ON CONFLICT DO NOTHING";
  const heard = (t: TenantFixture, call: string | null = null) => as('worker', { account: t.accountId }, (db) => db.query(HEARD, [NUMBER, call]));
  const hide = (t: TenantFixture) => as('worker', { account: t.accountId }, (db) => db.query('UPDATE voice_dnc_entries SET erased_at=now() WHERE phone_number=$1', [NUMBER]));
  /** An admin of the workspace takes out everything they can; how many that was. */
  const adminRemoves = (t: TenantFixture) => as('app', { account: t.accountId, user: t.users.admin.userId, member: 'admin' },
    async (db) => (await db.query('UPDATE voice_dnc_entries SET removed_at=now(), removed_by=app_user_id()')).rowCount);
  /** Oldest first; the ones that count as `open`. */
  const entries = async (t: TenantFixture) => (await q<{ source: string; call_id: string | null; open: boolean; hidden: boolean }>(`SELECT source, call_id::text, removed_at IS NULL AS open, erased_at IS NOT NULL AS hidden
    FROM voice_dnc_entries WHERE account_id=$1 AND phone_number=$2 ORDER BY removed_at NULLS LAST, created_at`, [t.accountId, NUMBER]));
  /** Our staff record a complaint in a transaction that is still open while `work` runs. */
  const recording = (t: TenantFixture, work: () => Promise<void>) => as('platform', {}, async (db) => {
    await db.query("SELECT crm_platform_voice_complaint_add($1,'unwanted_call','operator',$2,$3,$4)", [t.accountId, NUMBER, STAFF, REASON]);
    await work();
  });
  const trails = async (t: TenantFixture) => ({
    ours: await q('SELECT action, admin_email, reason, target_ref, detail FROM platform_audit_log WHERE target_account_id=$1 ORDER BY created_at, id', [t.accountId]),
    theirs: await q("SELECT * FROM audit_logs WHERE account_id=$1 AND metadata ? 'platform_audit_id' ORDER BY created_at, id", [t.accountId]) });
  /** Until a statement with this text waits for a lock. */
  const waiting = (text: string) => vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $1", [`%${text}%`])).toHaveLength(1), { timeout: 5000, interval: 20 });

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicecomplaints' }));
    ({ owner: boss, admin: billing, agent: support, viewer: stranger } = a.users);
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', boss.email);
    for (const [user, role] of [[billing, 'billing'], [support, 'support']] as const)
      await q('INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,$2,$3)', [user.email.toLowerCase(), role, boss.email]);
    for (const user of people()) {
      await signedRequest(user, 'GET', '/'); // makes the session
      await q("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,'totp','test-only',now())", [user.userId]);
    }
  }, 60_000);
  beforeEach(async () => {
    await q('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=ANY($1)', [people().map((user) => user.userId)]);
    // Staff may change 30 things a minute: more than one case here, less than all of them.
    await q('DELETE FROM auth_rate_limits WHERE key=ANY($1)', [people().map((user) => rateLimitStorageKey(`platform:write:${user.userId}`, 60_000))]);
  });
  afterEach(async () => {
    for (const table of ['voice_dnc_entries', 'voice_complaints', 'voice_calls']) await q(`DELETE FROM ${table} WHERE account_id=ANY($1)`, [both()]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a) {
      await q('DELETE FROM platform_staff WHERE added_by_email=$1', [boss.email]);
      await cleanupTenants(both());
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('owners of the console and support read and change, billing does not, and nobody else learns that it exists', async () => {
    const calls: [string, number, (user: FixtureUser) => Promise<{ status: number }>][] = [
      ['read', 200, async (u) => complaintsGET(await signedRequest(u, 'GET', COMPLAINTS))],
      // A wrong body passes the door and fails there.
      ['record', 400, (u) => record(a, { kind: 'rude' }, u)],
      ['allow', 400, (u) => allow(a, { phone: null }, u)],
      ['close', 400, (u) => close(a, randomUUID(), { result: 'done' }, u)],
    ];
    for (const [name, inside, call] of calls) {
      const got = [];
      for (const user of people()) got.push((await call(user)).status);
      expect([name, ...got]).toEqual([name, inside, 403, inside, 404]);
    }
  });

  it('changes nothing without a recent MFA, the CSRF token, our own origin or a reason', async () => {
    const { body: { id } } = await record(b), before = await trails(b);
    for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }]) {
      for (const run of [() => send({ action: 'record', accountId: b.accountId, kind: 'other', source: 'other', phone: null }, support, options),
        () => send({ action: 'allow_number', accountId: b.accountId, phone: TYPED }, support, options), () => close(b, id, {}, support, options)]) expect((await run()).status, JSON.stringify(options)).toBe(403);
    }
    for (const run of [() => record(b, { reason: 'short' }), () => allow(b, { reason: 'short' }), () => close(b, id, { reason: 'short' })]) expect(await run()).toMatchObject({ status: 400, body: { code: 'reason_required' } });
    await q("UPDATE auth_sessions SET mfa_verified_at=now() - interval '13 hours' WHERE user_id=$1", [support.userId]);
    for (const run of [() => record(b), () => allow(b), () => close(b, id)]) expect((await run()).body.code).toBe('mfa_step_up_required');
    await q('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=$1', [support.userId]);
    expect(await trails(b)).toEqual(before);
    expect(await mine()).toHaveLength(1);
    expect(await entries(b)).toEqual([{ source: 'complaint', call_id: null, open: true, hidden: false }]);
  });

  it('records a complaint as ours, for the workspace named only, and the workspace cannot take its number out', async () => {
    const made = await record(b);
    expect(made).toEqual({ status: 200, body: { id: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    expect(await q('SELECT account_id::text, kind, source, by_staff, call_id, created_by, closed_at, result FROM voice_complaints WHERE id=$1', [made.body.id]))
      .toEqual([{ account_id: b.accountId, kind: 'unwanted_call', source: 'operator', by_staff: true, call_id: null, created_by: null, closed_at: null, result: null }]);
    expect(await adminRemoves(b)).toBe(0);
    expect(await entries(b)).toEqual([{ source: 'complaint', call_id: null, open: true, hidden: false }]);
    expect(await entries(a)).toEqual([]);
    // Without a number nothing goes on the list.
    expect((await record(a, { kind: 'privacy', source: 'authority', phone: null })).status).toBe(200);
    expect(await entries(a)).toEqual([]);
    expect(await record({ ...a, accountId: randomUUID() })).toMatchObject({ status: 404, body: { code: 'unknown_account' } });
  });

  it('an entry the workspace could remove gives way to ours and keeps its call; a removed one stays removed; a repeat makes no second entry', async () => {
    const call = await newCall(b);
    await heard(b, call);
    await heard(a);
    expect((await record(b)).status).toBe(200);
    expect(await entries(b)).toEqual([{ source: 'voice', call_id: call, open: false, hidden: false }, { source: 'complaint', call_id: call, open: true, hidden: false }]);
    expect(await entries(a)).toEqual([{ source: 'voice', call_id: null, open: true, hidden: false }]);
    expect((await record(b)).status).toBe(200);
    expect((await entries(b)).map((e) => [e.source, e.open])).toEqual([['voice', false], ['complaint', true]]);
    expect(await mine()).toHaveLength(2);
    // An admin took their own out before: the complaint makes a new one.
    expect(await adminRemoves(a)).toBe(1);
    expect((await record(a)).status).toBe(200);
    expect((await entries(a)).map((e) => [e.source, e.open])).toEqual([['voice', false], ['complaint', true]]);
  });

  it('an entry hidden after an erasure stays as it is and goes on counting; only our staff take it out, once', async () => {
    await heard(b);
    await hide(b);
    expect((await record(b)).status).toBe(200);
    expect(await entries(b)).toEqual([{ source: 'voice', call_id: null, open: true, hidden: true }]);
    expect(await adminRemoves(b)).toBe(0);
    expect(await allow(b)).toEqual({ status: 200, body: { changed: true } });
    expect(await allow(b)).toEqual({ status: 200, body: { changed: false } });
    expect(await entries(b)).toEqual([{ source: 'voice', call_id: null, open: false, hidden: true }]);
  });

  it('takes out one after a complaint in the workspace named only, and a new complaint puts it on again', async () => {
    await record(a);
    await record(b);
    expect((await allow(b)).body).toEqual({ changed: true });
    expect((await entries(b)).map((e) => e.open)).toEqual([false]);
    expect((await entries(a)).map((e) => e.open)).toEqual([true]);
    expect(await allow({ ...b, accountId: randomUUID() })).toMatchObject({ status: 404, body: { code: 'unknown_account' } });
    await record(b);
    expect((await entries(b)).map((e) => e.open)).toEqual([false, true]);
  });

  it('closes a complaint once, one of the workspace too, never under another workspace', async () => {
    const { body: { id } } = await record(b);
    const [own] = await q<{ id: string }>("INSERT INTO voice_complaints(account_id,kind,source,created_by) VALUES($1,'other','caller',$2) RETURNING id::text", [b.accountId, b.users.admin.userId]);
    expect(await close(a, id)).toMatchObject({ status: 404, body: { code: 'unknown_voice_complaint' } });
    expect(await close(b, randomUUID())).toMatchObject({ status: 404, body: { code: 'unknown_voice_complaint' } });
    expect((await close(b, 'nope')).status).toBe(404);
    expect((await mine('?open=1')).map((c) => c.id)).toEqual([id, own.id]);
    expect((await close(b, id, { result: 'not_ours' })).body).toEqual({ changed: true });
    expect((await close(b, id, { result: 'not_ours' })).body).toEqual({ changed: false });
    expect(await close(b, id, { result: 'solved' })).toMatchObject({ status: 409, body: { code: 'voice_complaint_closed' } });
    expect((await close(b, own.id)).body).toEqual({ changed: true });
    expect((await mine()).map((c) => [c.id, c.result])).toEqual(expect.arrayContaining([[id, 'not_ours'], [own.id, 'solved']]));
    expect((await mine()).find((c) => c.id === id)).toEqual({ id, accountId: b.accountId, accountName: expect.any(String), kind: 'unwanted_call', source: 'operator', byStaff: true, hasCall: false,
      createdAt: expect.stringMatching(/^\d{4}-.*Z$/), closedAt: expect.stringMatching(/^\d{4}-.*Z$/), result: 'not_ours' });
    // Closing leaves the number where it is.
    expect((await entries(b)).map((e) => e.open)).toEqual([true]);
    // An admin closes theirs at this moment: ours waits, and hears what became of it.
    for (const [result, expected] of [['solved', { status: 200, body: { changed: false } }], ['not_true', { status: 409, body: { code: 'voice_complaint_closed' } }]] as const) {
      const [{ id: raced }] = await q<{ id: string }>("INSERT INTO voice_complaints(account_id,kind,source,created_by) VALUES($1,'other','caller',$2) RETURNING id::text", [b.accountId, b.users.admin.userId]);
      let ours!: ReturnType<typeof close>;
      await as('app', { account: b.accountId, user: b.users.admin.userId, member: 'admin' }, async (db) => {
        expect((await db.query("UPDATE voice_complaints SET closed_at=now(), result='solved' WHERE id=$1", [raced])).rowCount).toBe(1);
        ours = close(b, raced, { result });
        await waiting('crm_platform_voice_complaint_close(');
      });
      expect(await ours).toMatchObject(expected);
    }
  });

  it('lists the open ones first, oldest first, then the newest closed ones, page by page', async () => {
    const call = await newCall(b), made: string[] = [];
    for (const [t, day, closedDay, callId] of [[a, 3, null, null], [b, 1, null, call], [a, 2, 5, null], [b, 4, 6, null]] as const)
      made.push((await q<{ id: string }>(`INSERT INTO voice_complaints(account_id,kind,source,call_id,created_at,closed_at,result) VALUES($1,'other','caller',$2,$3,$4,$5) RETURNING id::text`,
        [t.accountId, callId, `2026-01-0${day}T00:00:00Z`, closedDay && `2026-01-0${closedDay}T00:00:00Z`, closedDay && 'solved']))[0].id);
    expect((await mine()).map((c) => c.id)).toEqual([made[1], made[0], made[3], made[2]]);
    expect((await mine('?open=1')).map((c) => c.id)).toEqual([made[1], made[0]]);
    expect((await mine())[0]).toEqual({ id: made[1], accountId: b.accountId, accountName: expect.any(String), kind: 'other', source: 'caller', byStaff: false, hasCall: true,
      createdAt: '2026-01-01T00:00:00.000Z', closedAt: null, result: null });
    const [{ open, all }] = await q<{ open: number; all: number }>('SELECT count(*) FILTER (WHERE closed_at IS NULL)::int AS open, count(*)::int AS all FROM voice_complaints');
    expect([(await read()).total, (await read('?open=1')).total]).toEqual([all, open]);
    expect(await read('?page=9999')).toMatchObject({ page: 9999, pageSize: 50, total: all, items: [] });
    const part = (limit: number | null, offset: number | null) => as('platform', {}, async (db) => (await db.query('SELECT crm_platform_voice_complaints(NULL,$1,$2) AS r', [limit, offset])).rows[0].r.items as Row[]);
    const whole = await part(100, 0);
    expect(await part(1, 1)).toEqual([whole[1]]);
    expect(await part(0, -5)).toEqual([whole[0]]);
    expect(await part(null, null)).toEqual(whole.slice(0, 50));
  });

  it('both audit trails hold every change, and the number stands in the list alone', async () => {
    const before = await trails(b);
    const { body: { id } } = await record(b), [{ id: entry }] = await q<{ id: string }>('SELECT id::text FROM voice_dnc_entries WHERE account_id=$1', [b.accountId]);
    await close(b, id);
    await allow(b);
    await close(b, id);
    await allow(b);
    const after = await trails(b), by = { admin_email: support.email.toLowerCase(), reason: REASON };
    expect(after.ours.slice(before.ours.length)).toEqual([
      { action: 'voice.complaint.recorded', ...by, target_ref: id, detail: { kind: 'unwanted_call', source: 'operator', number_given: true, entry_id: entry, replaced: false } },
      { action: 'voice.complaint.closed', ...by, target_ref: id, detail: { result: 'solved', by_staff: true } },
      { action: 'voice.dnc.removed', ...by, target_ref: entry, detail: { source: 'complaint', hidden: false } }]);
    expect(after.theirs.slice(before.theirs.length)).toMatchObject([['voice.complaint.recorded', id], ['voice.complaint.closed', id], ['voice.dnc.removed', entry]]
      .map(([action, resource_id]) => ({ action, resource_id, user_id: null })));
    // The entry it names is the one that counts then: the new one, or the hidden one that stayed.
    const detail = async () => (await trails(b)).ours.at(-1)!.detail, open = async () => (await q<{ id: string }>('SELECT id::text FROM voice_dnc_entries WHERE account_id=$1 AND removed_at IS NULL', [b.accountId]))[0]?.id;
    await heard(b);
    await record(b);
    expect(await detail()).toMatchObject({ entry_id: await open(), replaced: true });
    await record(b);
    expect(await detail()).toMatchObject({ entry_id: await open(), replaced: false });
    await hide(b);
    await record(b);
    expect(await detail()).toMatchObject({ entry_id: await open(), replaced: false });
    await record(b, { phone: null });
    expect(await detail()).toMatchObject({ number_given: false, entry_id: null, replaced: false });
    // Typed into the reason it would stay in the trail for good.
    for (const reason of ['Call 90000 12345 no more', `The person at ${TYPED}`, 'Number (090000)-12345 asks', 'Ends with 00012345, he says']) {
      for (const run of [record, allow]) expect(await run(b, { reason }), reason).toMatchObject({ status: 400, body: { code: 'reason_has_number' } });
    }
    expect((await record(b, { reason: 'Letter 90000 of 12 March 2026' })).status).toBe(200);
    const text = JSON.stringify([await trails(b), await read(), await q('SELECT * FROM voice_complaints WHERE account_id=$1', [b.accountId])]).replace(/[^0-9a-z]/gi, '');
    expect(text).not.toContain('9000012345');
  });

  it('a number in a wrong form is refused before any write, and no part of the error holds it', async () => {
    const add = (phone: string) => as('platform', {}, (db) => db.query("SELECT crm_platform_voice_complaint_add($1,'other','other',$2,$3,$4)", [b.accountId, phone, STAFF, REASON]));
    const remove = (phone: string) => as('platform', {}, (db) => db.query('SELECT crm_platform_voice_dnc_remove($1,$2,$3,$4)', [b.accountId, phone, STAFF, REASON]));
    for (const wrong of ['', '123456', '1234567890123456', '09000012345', '+919000012345', '9109000012345', '91 9000012345', `${NUMBER}\n`]) {
      for (const run of [add, remove]) {
        const error = await run(wrong).then(() => null, (e: Error) => e);
        expect(error, JSON.stringify(wrong)).toMatchObject({ code: '22023', message: 'invalid_phone' });
        const digits = wrong.replace(/\D/g, '');
        if (digits) expect(JSON.stringify([error, error!.message, error!.stack])).not.toContain(digits);
      }
    }
    await expect(as('platform', {}, (db) => db.query('SELECT crm_platform_voice_dnc_remove($1,NULL,$2,$3)', [b.accountId, STAFF, REASON]))).rejects.toMatchObject({ message: 'invalid_phone' });
    expect(await record(b, { phone: '90000 12345' })).toEqual({ status: 400, body: { error: 'invalid_phone', code: 'invalid_phone' } });
    expect(await q('SELECT 1 FROM voice_complaints WHERE account_id=$1', [b.accountId])).toEqual([]);
    expect(await q('SELECT 1 FROM voice_dnc_entries WHERE account_id=$1', [b.accountId])).toEqual([]);
  });

  it('the functions check the code, the reason and the person again', async () => {
    const { body: { id } } = await record(b);
    const call = (sql: string, args: unknown[]) => as('platform', {}, (db) => db.query(`SELECT ${sql}`, args)).then(() => 'done', (e: Error) => e.message);
    const add = (over: unknown[]) => call('crm_platform_voice_complaint_add($1,$2,$3,$4,$5,$6)', [b.accountId, 'other', 'other', null, STAFF, REASON].map((v, i) => (over[i] === undefined ? v : over[i])));
    const shut = (over: unknown[]) => call('crm_platform_voice_complaint_close($1,$2,$3,$4,$5)', [b.accountId, id, 'solved', STAFF, REASON].map((v, i) => (over[i] === undefined ? v : over[i])));
    const remove = (over: unknown[]) => call('crm_platform_voice_dnc_remove($1,$2,$3,$4)', [b.accountId, NUMBER, STAFF, REASON].map((v, i) => (over[i] === undefined ? v : over[i])));
    const no = undefined;
    for (const wrong of ['rude', null]) expect([await add([no, wrong]), await add([no, no, wrong]), await shut([no, no, wrong])]).toEqual(Array(3).fill('invalid_voice_complaint'));
    for (const wrong of ['too short ', null]) expect([await add([no, no, no, no, no, wrong]), await shut([no, no, no, no, wrong]), await remove([no, no, no, wrong])]).toEqual(Array(3).fill('reason_required'));
    for (const wrong of ['nobody', null]) expect([await add([no, no, no, no, wrong]), await shut([no, no, no, wrong]), await remove([no, no, wrong])]).toEqual(Array(3).fill('admin email is required'));
    // The route asks too, so here without it.
    const told = 'Ends with 000-12345, he says';
    expect([await add([no, no, no, NUMBER, no, told]), await remove([no, no, no, told])]).toEqual(Array(2).fill('reason_has_number'));
    expect([await add([null]), await shut([null]), await remove([null])]).toEqual(['unknown_account', 'unknown_voice_complaint', 'unknown_account']);
    expect(await mine()).toHaveLength(1);
  });

  it('two complaints about one number at once leave one entry, ours', async () => {
    await heard(b, await newCall(b));
    const results = await Promise.all([record(b), record(b, {}, boss), record(b)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await entries(b)).map((e) => [e.source, e.open])).toEqual([['voice', false], ['complaint', true]]);
    expect(await mine()).toHaveLength(3);
    const gone = await Promise.all([allow(b), allow(b, {}, boss)]);
    expect(gone.map((r) => r.body.changed).sort()).toEqual([false, true]);
  });

  it('a wish in a call at the same moment: whoever is first, ours counts in the end and nobody fails', async () => {
    const call = await newCall(b);
    // The caller's wish is written but not yet committed: the complaint waits, then takes its place.
    let complaint!: ReturnType<typeof record>;
    await as('worker', { account: b.accountId }, async (db) => {
      await db.query(HEARD, [NUMBER, call]);
      complaint = record(b);
      await waiting('crm_platform_voice_complaint_add(');
    });
    expect((await complaint).status).toBe(200);
    expect(await entries(b)).toEqual([{ source: 'voice', call_id: call, open: false, hidden: false }, { source: 'complaint', call_id: call, open: true, hidden: false }]);
    // The same call is live: it holds its row and then wants the entry, as the app does. Call first, entry second, on both sides.
    await q('DELETE FROM voice_dnc_entries WHERE account_id=$1', [b.accountId]);
    await heard(b, call);
    await as('worker', { account: b.accountId }, async (db) => {
      await db.query('SELECT 1 FROM voice_calls WHERE id=$1 FOR UPDATE', [call]);
      complaint = record(b);
      await waiting('crm_platform_voice_complaint_add(');
      expect((await db.query(HEARD, [NUMBER, call])).rowCount).toBe(0);
    });
    expect((await complaint).status).toBe(200);
    expect((await entries(b)).map((e) => [e.source, e.open])).toEqual([['voice', false], ['complaint', true]]);
  });

  it('a contact erased, or a call deleted, at the same moment: the entry stays hidden, and the new one is without the call', async () => {
    const call = await newCall(b);
    await heard(b, call);
    let complaint!: ReturnType<typeof record>;
    await as('worker', { account: b.accountId }, async (db) => {
      await db.query('DELETE FROM voice_calls WHERE id=$1', [call]);
      complaint = record(b);
      await waiting('crm_platform_voice_complaint_add(');
    });
    expect((await complaint).status).toBe(200);
    expect(await entries(b)).toEqual([{ source: 'voice', call_id: null, open: false, hidden: false }, { source: 'complaint', call_id: null, open: true, hidden: false }]);
    await q('DELETE FROM voice_dnc_entries WHERE account_id=$1', [b.accountId]);
    await heard(b);
    await as('worker', { account: b.accountId }, async (db) => {
      await db.query('UPDATE voice_dnc_entries SET erased_at=now() WHERE phone_number=$1', [NUMBER]);
      complaint = record(b);
      await waiting('crm_platform_voice_complaint_add(');
    });
    expect((await complaint).status).toBe(200);
    expect(await entries(b)).toEqual([{ source: 'voice', call_id: null, open: true, hidden: true }]);
  });

  it('a complaint that replaces the entry while a number is taken out, or its contact erased, leaves no entry open or shown', async () => {
    await heard(b);
    let allowed!: ReturnType<typeof allow>;
    await recording(b, async () => {
      allowed = allow(b);
      await waiting('crm_platform_voice_dnc_remove(');
    });
    expect(await allowed).toEqual({ status: 200, body: { changed: true } });
    expect((await entries(b)).map((e) => [e.source, e.open])).toEqual([['voice', false], ['complaint', false]]);

    await q('DELETE FROM voice_dnc_entries WHERE account_id=$1', [b.accountId]);
    const [{ id: contactId }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Caller') RETURNING id::text", [b.accountId, b.users.owner.userId, NUMBER]);
    await heard(b);
    // Their call had another number then, which another contact has now: not hidden, whichever of the two looks.
    const OTHER = '919811100022', call = await newCall(b);
    await q('UPDATE voice_calls SET contact_id=$2, remote_phone=NULL WHERE id=$1', [call, contactId]);
    await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Other')", [b.accountId, b.users.owner.userId, OTHER]);
    await q("INSERT INTO voice_dnc_entries(account_id,phone_number,source,call_id) VALUES($1,$2,'voice',$3)", [b.accountId, OTHER, call]);
    let erased!: ReturnType<typeof runContactErasure>;
    await recording(b, async () => {
      erased = runContactErasure(b.accountId, { contactId }, randomUUID());
      await waiting('UPDATE voice_dnc_entries SET erased_at');
    });
    expect(await erased).toMatchObject({ doNotCallKept: 1, doNotCallRemoved: 1, contacts: 1 });
    expect(await entries(b)).toEqual([{ source: 'complaint', call_id: null, open: true, hidden: true }]);
    expect(await q('SELECT source, call_id, removed_at, erased_at FROM voice_dnc_entries WHERE account_id=$1 AND phone_number=$2', [b.accountId, OTHER])).toEqual([{ source: 'voice', call_id: null, removed_at: null, erased_at: null }]);
  });

  it('only the platform role runs the functions, and it has no other way to the tables', async () => {
    const rights = await q(`SELECT proname AS name, prosecdef AS definer, proconfig AS config, has_function_privilege('bodhinox_platform', oid, 'EXECUTE') AS platform,
      has_function_privilege('bodhinox_app', oid, 'EXECUTE') OR has_function_privilege('bodhinox_auth', oid, 'EXECUTE') OR has_function_privilege('bodhinox_worker', oid, 'EXECUTE')
        OR has_function_privilege('public', oid, 'EXECUTE') AS others
      FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname=ANY($1) ORDER BY proname`, [FUNCTIONS]);
    expect(rights).toEqual(FUNCTIONS.map((name) => ({ name, definer: true, config: ['search_path=public, pg_temp'], platform: true, others: false })));
    for (const role of ['app', 'auth', 'worker'] as const)
      await expect(as(role, { account: b.accountId, user: b.users.owner.userId, member: 'owner' }, (db) => db.query('SELECT crm_platform_voice_complaints(false,1,0)')), role).rejects.toMatchObject({ code: '42501' });
    for (const table of ['voice_complaints', 'voice_dnc_entries']) await expect(as('platform', {}, (db) => db.query(`SELECT 1 FROM ${table}`)), table).rejects.toMatchObject({ code: '42501' });
  });
});
