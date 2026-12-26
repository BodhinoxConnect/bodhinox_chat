// ca3-b: numbers for outside workspaces on a real PostgreSQL (prisma/migrations/20270421100000_voice_line_onboarding and the four after it):
// a request and the order of its steps, the ids at the phone company, the declaration only a super admin records, giving back by the owner
// only, rent from free money only, and workspace isolation in all of it. The rent of 5000 paise is invented.
import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const connectionString = process.env.TEST_DATABASE_URL;
const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const mark = randomUUID().slice(0, 8);
const STAFF = `lines-${mark}@example.invalid`, REASON = 'Written by a database test';
const RENT = 5000;
type Role = 'app' | 'worker' | 'platform';
type Member = 'owner' | 'admin' | 'agent' | 'viewer';
type Row = Record<string, unknown>;

let pool: pg.Pool;
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Row[];
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];

/** Runs as a constrained role inside one workspace, as withTenant does; row security applies. Commits unless it throws. */
async function as<T>(role: Role, account: string, work: (db: pg.PoolClient) => Promise<T>, member: Member = 'owner'): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL ROLE bodhinox_${role}`);
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.account_role',$3,true)",
      [role === 'platform' ? '' : account, account === B ? ownerB : ownerA, member]);
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
const run = (role: Role, account: string, sql: string, params: unknown[] = [], member: Member = 'owner') =>
  as(role, account, (db) => db.query(sql, params), member);
/** The PostgreSQL error code, or the number of rows the statement touched. */
const outcome = (promise: Promise<pg.QueryResult>) => promise.then((r) => r.rowCount, (error: { code?: string }) => error.code ?? String(error));
/** The fixed code a platform function refuses with, else what it returned. */
const answer = (promise: Promise<pg.QueryResult>) => promise.then((r) => r.rows[0].r as unknown, (error: Error) => error.message);
const DENIED = '42501', FK = '23503', UNIQUE = '23505', CHECK = '23514', REFUSED = '22023';

const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('');
const lineNumber = () => `9122${digits(8)}`, mobile = () => `919${digits(9)}`;
const code = () => randomUUID().replaceAll('-', '');
async function newLine(account: string, over: Row = {}) {
  const row: Row = { id: randomUUID(), label: 'Front desk', phone_number: lineNumber(), ...over }, columns = Object.keys(row);
  await run('worker', account, `INSERT INTO voice_lines(${columns.join(',')}) VALUES(${columns.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  return { id: row.id as string, number: row.phone_number as string };
}
const REQUEST = `INSERT INTO voice_line_requests(label,legal_name,document_type,area,emergency_ack_at,created_by)
  VALUES('Front desk','Test Traders','gst','022',now(),$1) RETURNING id`;
const request = async (account: string) => (await run('app', account, REQUEST, [ownerA], 'admin')).rows[0].id as string;
const cancel = (account: string, id: string, member: Member = 'admin') =>
  outcome(run('app', account, 'UPDATE voice_line_requests SET cancelled_at=now() WHERE id=$1', [id], member));
const move = (id: string, status: string, reasonCode: string | null = null, reason = REASON) =>
  answer(run('platform', '', 'SELECT crm_platform_voice_line_request_set($1,$2,$3,$4,$5) AS r', [id, status, reasonCode, STAFF, reason]));
const step = (account: string, id: string, status: string, line: string | null = null) =>
  outcome(run('worker', account, 'UPDATE voice_line_requests SET status=$2, line_id=$3 WHERE id=$1', [id, status, line]));
const requestRow = (id: string) => one('SELECT status, reason_code, line_id, closed_at IS NOT NULL AS closed FROM voice_line_requests WHERE id=$1', [id]);
const link = (account: string, subaccount: string | null, compliance: string | null, reason = REASON) =>
  answer(run('platform', '', 'SELECT crm_platform_voice_provider_link($1,$2,$3,$4,$5) AS r', [account, subaccount, compliance, STAFF, reason]));
const declare = (line: string, over: { on?: string | null; reference?: string | null; withdraw?: boolean; email?: string; reason?: string; owner?: boolean | null } = {}) =>
  answer(run('platform', '', 'SELECT crm_platform_voice_declaration_set($1,$2,$3,$4,$5,$6,$7) AS r', [line, over.on === undefined ? (over.withdraw ? null : '2026-01-05') : over.on,
    over.reference === undefined ? (over.withdraw ? null : 'REF-1') : over.reference, over.withdraw ?? false, over.email ?? STAFF, over.reason ?? REASON, over.owner === undefined ? true : over.owner]));

const balance = async (account: string) => Number((await one('SELECT balance_paise AS n FROM voice_wallets WHERE account_id=$1', [account])).n);
const credit = (account: string, paise: number) => run('platform', '', "SELECT crm_platform_voice_wallet_entry($1,'credit',$2,NULL,$3,$4,$5)", [account, paise, randomUUID(), STAFF, REASON]);
const RENT_ENTRY = `INSERT INTO voice_wallet_ledger(kind,amount_paise,entry_key,line_id,period_start)
  VALUES('rent',$2,'rent:' || $1::text || ':' || $3::text,$1::uuid,$3::text::date)`;
const rent = (account: string, line: string, period: string, paise = -RENT, tail = '') => outcome(run('worker', account, RENT_ENTRY + tail, [line, paise, period]));
const HOLD = 'INSERT INTO voice_wallet_holds(call_id,amount_paise,paise_per_minute,max_seconds) VALUES($1,$2,600,300)';
/** What a rent entry is refused with, by name. */
const rentRefusal = (account: string, line: string, period: string) => run('worker', account, RENT_ENTRY, [line, -1, period]).then(() => 'accepted', (error: Error) => error.message);
const release = (account: string) => run('worker', account, "UPDATE voice_wallet_holds SET state='released', settled_at=now() WHERE state='open'");

describe.skipIf(!connectionString)('Numbers for outside workspaces on PostgreSQL (ca3-b)', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 6 });
    if (!/test/i.test((await one('SELECT current_database() AS name')).name as string)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Lines test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB]]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Lines A',$2),($3,'Lines B',$4)", [A, ownerA, B, ownerB]);
    await all("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    for (const account of [A, B]) await run('worker', account, 'INSERT INTO voice_wallets(account_id) VALUES($1)', [account]);
  });
  afterAll(async () => {
    try {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await all('DELETE FROM voice_rate_cards WHERE created_by_email=$1', [STAFF]);
      await all('DELETE FROM platform_staff WHERE email LIKE $1', [`%-${mark}@example.invalid`]);
    } finally {
      await pool?.end();
    }
  });

  describe('a request for a number', () => {
    it('an admin adds one and cancels it; one is open at a time; nobody else in the workspace sees it, and no step is written by hand', async () => {
      for (const member of ['agent', 'viewer'] as const) expect(await outcome(run('app', A, REQUEST, [ownerA], member)), member).toBe(DENIED);
      const id = await request(A);
      expect(await requestRow(id)).toEqual({ status: 'submitted', reason_code: null, line_id: null, closed: false });
      expect(await outcome(run('app', A, REQUEST, [ownerA], 'admin'))).toBe(UNIQUE);
      expect((await run('app', A, 'SELECT * FROM voice_line_requests', [], 'agent')).rows).toEqual([]);
      expect(await cancel(A, id, 'agent')).toBe(0);
      for (const set of ["status='approved'", 'closed_at=now()', "legal_name='Other'", "reason_code='x'", 'line_id=NULL'])
        expect(await outcome(run('app', A, `UPDATE voice_line_requests SET ${set} WHERE id=$1`, [id])), set).toBe(DENIED);
      expect(await outcome(run('app', A, "INSERT INTO voice_line_requests(label,legal_name,document_type,emergency_ack_at,status) VALUES('a','b','gst',now(),'approved')"))).toBe(DENIED);
      expect(await cancel(A, id)).toBe(1);
      expect(await requestRow(id)).toMatchObject({ status: 'cancelled', closed: true });
      expect(await cancel(A, id)).toBe(REFUSED);
      expect(await outcome(run('app', A, 'UPDATE voice_line_requests SET cancelled_at=NULL WHERE id=$1', [id]))).toBe(REFUSED);
      expect(await cancel(A, await request(A))).toBe(1);
    });

    it('cannot be made without the word on emergency calls, or with an unknown document or area', async () => {
      const add = (columns: string, values: string) => outcome(run('app', A, `INSERT INTO voice_line_requests(${columns}) VALUES(${values})`));
      expect(await add('label,legal_name,document_type', "'a','b','gst'")).toBe('23502');
      for (const values of ["'a','b','passport',NULL", "'a','b','gst','011'", "' a','b','gst',NULL", "'a','','gst',NULL"])
        expect(await add('label,legal_name,document_type,area,emergency_ack_at', `${values},now()`), values).toBe(CHECK);
    });

    it('goes through its steps in order: staff check it, the worker approves and connects it, and a closed one stays closed', async () => {
      const id = await request(A), line = await newLine(A), foreign = await newLine(B);
      expect(await move(id, 'needs_customer', 'name_differs')).toBe('voice_line_request_move');
      for (const status of ['approved', 'connected', 'needs_customer', 'cancelled']) expect([REFUSED, CHECK], status).toContain(await step(A, id, status, line.id));
      expect(await move(id, 'checking')).toBe(true);
      expect(await move(id, 'checking')).toBe(false);
      expect(await move(id, 'needs_customer', 'name_differs')).toBe(true);
      expect(await move(id, 'needs_customer', 'document_expired')).toBe(true);
      expect(await requestRow(id)).toMatchObject({ status: 'needs_customer', reason_code: 'document_expired' });
      expect(await step(A, id, 'approved')).toBe(REFUSED);
      expect(await move(id, 'checking')).toBe(true);
      expect(await requestRow(id)).toMatchObject({ status: 'checking', reason_code: null });
      expect(await step(A, id, 'connected', line.id)).toBe(REFUSED);
      expect(await step(A, id, 'rejected')).toBe(CHECK);
      expect(await step(A, id, 'approved')).toBe(1);
      expect(await step(A, id, 'connected')).toBe(REFUSED);
      expect(await step(A, id, 'connected', foreign.id)).toBe(FK);
      expect(await step(A, id, 'connected', line.id)).toBe(1);
      expect(await requestRow(id)).toEqual({ status: 'connected', reason_code: null, line_id: line.id, closed: true });
      expect(await cancel(A, id)).toBe(REFUSED);
      expect(await move(id, 'rejected', 'by_mistake')).toBe('voice_line_request_move');
      expect(await step(A, id, 'approved', line.id)).toBe(REFUSED);
      expect(await outcome(run('worker', A, 'UPDATE voice_line_requests SET closed_at=NULL WHERE id=$1', [id]))).toBe(DENIED);
      // A connected request makes room for the next one.
      const next = await request(A);
      expect(await move(next, 'rejected', 'not_admitted')).toBe(true);
      expect(await move(next, 'rejected', 'other_reason')).toBe('voice_line_request_move');
      expect(await requestRow(next)).toMatchObject({ status: 'rejected', reason_code: 'not_admitted', closed: true });
    });

    it('staff can only move it to three steps, with a reason code where the customer needs one, and each change is in both audit logs', async () => {
      const id = await request(A);
      for (const [status, reasonCode] of [['approved', null], ['connected', null], ['cancelled', null], ['submitted', null], ['rejected', null], ['needs_customer', null],
        ['checking', 'why'], ['rejected', 'Not a code'], [null, null]] as const)
        expect(await move(id, status as string, reasonCode), String(status)).toBe('invalid_voice_line_request');
      expect(await move(id, 'checking', null, 'short')).toBe('reason_required');
      expect(await move(randomUUID(), 'checking')).toBe('unknown_voice_line_request');
      expect(await move(id, 'checking')).toBe(true);
      const logged = await all("SELECT target_account_id, admin_email, reason, detail FROM platform_audit_log WHERE action='voice_line.request_set' AND target_ref=$1", [id]);
      expect(logged).toEqual([{ target_account_id: A, admin_email: STAFF, reason: REASON, detail: { before: 'submitted', after: 'checking', reason_code: null } }]);
      expect((await all("SELECT 1 FROM audit_logs WHERE account_id=$1 AND action='voice_line.request_set' AND resource_id=$2", [A, id])).length).toBe(1);
      expect(await cancel(A, id)).toBe(1);
    });
  });

  describe('the ids at the phone company', () => {
    it('are never on two workspaces, are written by staff only, and the browser role cannot read them', async () => {
      const sub = code(), application = randomUUID();
      expect(await link(A, sub, null)).toBe(true);
      expect(await link(A, sub, application)).toBe(true);
      expect(await link(A, sub, application)).toBe(false);
      expect(await link(B, sub, null)).toBe('provider_id_in_use');
      expect(await link(B, code(), application)).toBe('provider_id_in_use');
      expect(await all('SELECT 1 FROM voice_provider_accounts WHERE account_id=$1', [B])).toEqual([]);
      for (const [s, c] of [['short', null], [`${sub} `, null], [sub, 'x'], [null, application]] as const) expect(await link(B, s, c)).toBe('invalid_provider_id');
      expect(await link(randomUUID(), code(), null)).toBe('unknown_account');
      expect(await link(B, code(), null, 'short')).toBe('reason_required');

      expect((await run('app', A, 'SELECT account_id, kyc_status, checked_at FROM voice_provider_accounts', [], 'admin')).rows).toEqual([{ account_id: A, kyc_status: 'unknown', checked_at: null }]);
      expect((await run('app', A, 'SELECT kyc_status FROM voice_provider_accounts', [], 'agent')).rows).toEqual([]);
      for (const column of ['subaccount_id', 'compliance_id', 'last_error', '*']) expect(await outcome(run('app', A, `SELECT ${column} FROM voice_provider_accounts`)), column).toBe(DENIED);
      for (const role of ['app', 'worker'] as const) for (const sql of [`UPDATE voice_provider_accounts SET subaccount_id='${code()}'`, 'UPDATE voice_provider_accounts SET compliance_id=NULL',
        `INSERT INTO voice_provider_accounts(account_id,subaccount_id) VALUES('${A}','${code()}')`, 'DELETE FROM voice_provider_accounts']) expect(await outcome(run(role, A, sql)), `${role} ${sql}`).toBe(DENIED);
      expect(await outcome(run('app', A, "UPDATE voice_provider_accounts SET kyc_status='accepted'"))).toBe(DENIED);
      // The workspace reads its own audit log: no id of the phone company in it.
      expect(JSON.stringify(await all("SELECT * FROM audit_logs WHERE account_id=$1 AND action='voice_line.linked'", [A]))).not.toMatch(new RegExp(`${sub}|${application}`));
      expect(await all("SELECT detail->'after' AS after FROM platform_audit_log WHERE action='voice_line.linked' AND target_account_id=$1 ORDER BY created_at DESC LIMIT 1", [A]))
        .toEqual([{ after: { subaccount_id: sub, compliance_id: application } }]);
    });

    it('new ids are unproven, and undoing the tie frees them for the right workspace', async () => {
      const sub = code(), application = randomUUID(), kyc = () => one('SELECT kyc_status, checked_at, last_error FROM voice_provider_accounts WHERE account_id=$1', [A]);
      const forgotten = { kyc_status: 'unknown', checked_at: null, last_error: null };
      expect(await link(A, sub, application)).toBe(true);
      expect(await outcome(run('worker', A, "UPDATE voice_provider_accounts SET kyc_status='accepted', checked_at=now(), last_error='too_many'"))).toBe(1);
      expect(await link(A, sub, application)).toBe(false);
      expect(await kyc()).toMatchObject({ kyc_status: 'accepted' });
      expect(await link(A, sub, randomUUID())).toBe(true);
      expect(await kyc()).toEqual(forgotten);
      await run('worker', A, "UPDATE voice_provider_accounts SET kyc_status='accepted'");
      expect(await link(A, null, null)).toBe(true);
      expect(await kyc()).toEqual(forgotten);
      expect(await outcome(run('worker', A, "UPDATE voice_provider_accounts SET kyc_status='accepted'"))).toBe(CHECK);
      expect(await link(B, sub, application)).toBe(true);
      expect(await link(B, null, null)).toBe(true);
      expect(await link(B, null, null)).toBe(false);
    });
  });

  describe('the declaration', () => {
    it('is recorded by a super admin only: an active one in the staff table, or an owner the server names', async () => {
      const line = await newLine(A), people = { super_admin: `super-${mark}@example.invalid`, billing: `billing-${mark}@example.invalid`, support: `support-${mark}@example.invalid` };
      for (const [role, email] of Object.entries(people)) await all('INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,$2,$3)', [email, role, STAFF]);
      for (const email of [STAFF, people.billing, people.support]) for (const owner of [false, null]) {
        expect(await declare(line.id, { email, owner }), email).toBe('platform_forbidden');
        expect(await declare(line.id, { email, owner, withdraw: true }), email).toBe('platform_forbidden');
      }
      expect(await declare(line.id, { email: people.super_admin.toUpperCase(), owner: false })).toMatch(/^[0-9a-f-]{36}$/);
      await all('UPDATE platform_staff SET removed_at=now() WHERE email=$1', [people.super_admin]);
      expect(await declare(line.id, { email: people.super_admin, owner: false, withdraw: true })).toBe('platform_forbidden');
      expect(await declare(line.id, { owner: true, withdraw: true })).toMatch(/^[0-9a-f-]{36}$/);
      expect(await all('SELECT recorded_by_email, withdrawn_by_email FROM voice_line_declarations WHERE line_id=$1', [line.id]))
        .toEqual([{ recorded_by_email: people.super_admin, withdrawn_by_email: STAFF }]);
    });

    it('no other role writes one, not even the worker, and nobody outside the console sees who recorded it', async () => {
      const line = await newLine(A);
      await declare(line.id);
      for (const role of ['app', 'worker', 'platform'] as const) for (const sql of [
        `INSERT INTO voice_line_declarations(account_id,line_id,declared_on,reference,recorded_by_email) VALUES('${A}','${line.id}','2026-01-05','x','x@example.invalid')`,
        'UPDATE voice_line_declarations SET withdrawn_at=NULL', "UPDATE voice_line_declarations SET reference='x'", 'DELETE FROM voice_line_declarations'])
        expect(await outcome(run(role, A, sql)), `${role} ${sql}`).toBe(DENIED);
      for (const role of ['app', 'worker'] as const) for (const column of ['recorded_by_email', 'withdrawn_by_email'])
        expect(await outcome(run(role, A, `SELECT ${column} FROM voice_line_declarations`)), role).toBe(DENIED);
      expect(await outcome(run('app', A, 'SELECT reference FROM voice_line_declarations'))).toBe(DENIED);
      const read = 'SELECT line_id, declared_on::text, withdrawn_at FROM voice_line_declarations WHERE line_id=$1';
      expect((await run('app', A, read, [line.id], 'admin')).rows).toEqual([{ line_id: line.id, declared_on: '2026-01-05', withdrawn_at: null }]);
      expect((await run('app', A, read, [line.id], 'agent')).rows).toEqual([]);
      expect((await run('worker', A, read, [line.id])).rows.length).toBe(1);
      for (const role of ['app', 'worker'] as const) expect((await run(role, B, read, [line.id])).rows, role).toEqual([]);
    });

    it('one counts per line; after a withdrawal a new one may follow; a removed line takes none', async () => {
      const line = await newLine(A), future = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
      for (const over of [{ on: null }, { on: future }, { reference: null }, { reference: '  ' }, { reference: 'x'.repeat(121) }, { withdraw: true, on: '2026-01-05' }, { withdraw: true, reference: 'x' }])
        expect(await declare(line.id, over), JSON.stringify(over)).toBe('invalid_voice_declaration');
      expect(await declare(line.id, { reason: 'short' })).toBe('reason_required');
      expect(await declare(randomUUID())).toBe('unknown_voice_line');
      expect(await declare(line.id, { withdraw: true })).toBe('unknown_voice_declaration');
      const both = await Promise.all([declare(line.id), declare(line.id)]);
      expect(both.filter((r) => r === 'voice_declaration_exists').length).toBe(1);
      const first = await declare(line.id, { withdraw: true });
      expect(both).toContain(first);
      const second = await declare(line.id, { reference: ' REF-2 ' });
      expect(second).not.toBe(first);
      expect(await all("SELECT action, target_ref, detail->>'declaration_id' AS id, detail->>'reference' AS reference FROM platform_audit_log WHERE target_ref=$1 ORDER BY created_at", [line.id])).toEqual([
        { action: 'voice_line.declared', target_ref: line.id, id: first, reference: 'REF-1' },
        { action: 'voice_line.declaration_withdrawn', target_ref: line.id, id: first, reference: null },
        { action: 'voice_line.declared', target_ref: line.id, id: second, reference: 'REF-2' },
      ]);
      await run('worker', A, 'UPDATE voice_lines SET deleted_at=now() WHERE id=$1', [line.id]);
      expect(await declare(line.id, { withdraw: true })).toBe(second);
      expect(await declare(line.id)).toBe('unknown_voice_line');
    });
  });

  describe('a line', () => {
    it('two workspaces never hold the same live number, also at the same moment', async () => {
      const number = lineNumber();
      const add = (account: string) => outcome(run('worker', account, "INSERT INTO voice_lines(label,phone_number) VALUES('Desk',$1)", [number]));
      expect((await Promise.all([add(A), add(B)])).map(String).sort()).toEqual(['1', UNIQUE]);
      expect(await all('SELECT 1 FROM voice_lines WHERE phone_number=$1', [number])).toHaveLength(1);
      const [{ account_id: holder }] = await all('SELECT account_id FROM voice_lines WHERE phone_number=$1', [number]);
      await run('worker', holder as string, 'UPDATE voice_lines SET deleted_at=now() WHERE phone_number=$1', [number]);
      expect(await add(holder === A ? B : A)).toBe(1);
    });

    it('an admin sets the fallback and the number to forward to, and nothing else of it', async () => {
      const line = await newLine(A), staffPhone = mobile();
      const set = (what: string, member: Member = 'admin') => outcome(run('app', A, `UPDATE voice_lines SET ${what} WHERE id='${line.id}'`, [], member));
      expect(await one('SELECT fallback, forward_number, rent_paid_to FROM voice_lines WHERE id=$1', [line.id])).toEqual({ fallback: 'message', forward_number: null, rent_paid_to: null });
      expect(await set(`fallback='forward', forward_number='${staffPhone}'`)).toBe(1);
      expect(await set("fallback='message'", 'agent')).toBe(0);
      for (const what of ["fallback='none'", "forward_number='12025550123'", "forward_number='912212345678'", "forward_number='+919876543210'"]) expect(await set(what), what).toBe(CHECK);
      for (const what of [`forward_allowed_number='${staffPhone}'`, 'rent_paid_to=now()', 'provider_released_at=now()', "phone_number='912200000000'", "status='active'"])
        expect(await set(what, 'owner'), what).toBe(DENIED);
      expect(await outcome(run('worker', A, 'UPDATE voice_lines SET forward_allowed_number=forward_number, rent_paid_to=now(), provider_released_at=now() WHERE id=$1', [line.id]))).toBe(1);
      expect(await outcome(run('app', A, 'SELECT sip_trunk_id FROM voice_lines'))).toBe(DENIED);
    });

    it('only the owner asks to give it back or takes that back', async () => {
      const line = await newLine(A);
      const ask = (sql: string, member: Member, account = A) => outcome(run('app', account, `UPDATE voice_lines SET ${sql} WHERE id='${line.id}'`, [], member));
      const wish = `release_requested_at=now(), release_requested_by='${ownerA}'`, none = 'release_requested_at=NULL, release_requested_by=NULL';
      expect(await ask(wish, 'admin')).toBe(DENIED);
      expect(await ask('release_requested_at=now()', 'admin')).toBe(DENIED);
      expect(await ask(`release_requested_by='${ownerA}'`, 'admin')).toBe(DENIED);
      expect(await ask(wish, 'agent')).toBe(0);
      expect(await ask(wish, 'owner', B)).toBe(0);
      expect(await ask(wish, 'owner')).toBe(1);
      expect(await ask(none, 'admin')).toBe(DENIED);
      expect(await ask("label='Renamed'", 'admin')).toBe(1);
      expect(await ask(none, 'owner')).toBe(1);
      expect(await outcome(pool.query(`UPDATE voice_lines SET ${wish} WHERE id='${line.id}'`))).toBe(DENIED);
    });

    it('a call says what the caller got instead of the AI', async () => {
      const insert = (fallback: string | null) => outcome(run('worker', A, `INSERT INTO voice_calls(channel,direction,status,livekit_call_id,max_call_seconds,ended_at,fallback)
        VALUES('pstn','inbound','missed',$1,300,now(),$2)`, [code(), fallback]));
      expect([await insert(null), await insert('message'), await insert('forward'), await insert('busy')]).toEqual([1, 1, 1, CHECK]);
      expect(await outcome(run('app', A, "UPDATE voice_calls SET fallback='message'"))).toBe(DENIED);
    });
  });

  describe('rent', () => {
    it('is taken once per line and month, also by two runs at once, and never below zero', async () => {
      const line = await newLine(A);
      await credit(A, 3 * RENT);
      const before = await balance(A);
      expect((await Promise.all([rent(A, line.id, '2026-01-31', -RENT, ' ON CONFLICT DO NOTHING'), rent(A, line.id, '2026-01-31', -RENT, ' ON CONFLICT DO NOTHING')])).sort()).toEqual([0, 1]);
      expect(await rent(A, line.id, '2026-01-31')).toBe(UNIQUE);
      expect(await balance(A)).toBe(before - RENT);
      expect(await rent(A, line.id, '2026-02-28')).toBe(1);
      expect(await rent(A, line.id, '2026-03-31', -(before - 2 * RENT + 1))).toBe(CHECK);
      expect(await rent(A, line.id, '2026-03-31', -(before - 2 * RENT))).toBe(1);
      expect(await balance(A)).toBe(0);
      expect(await rent(A, line.id, '2026-04-30')).toBe(CHECK);
      expect(Number((await one('SELECT sum(amount_paise) AS n FROM voice_wallet_ledger WHERE account_id=$1', [A])).n)).toBe(0);
    });

    it('takes free money only: what an open call holds stays, also when the call begins at the same moment', async () => {
      const line = await newLine(A);
      await credit(A, RENT);
      await run('worker', A, HOLD, [randomUUID(), 1]);
      expect(await rent(A, line.id, '2026-01-01')).toBe(CHECK);
      expect(await balance(A)).toBe(RENT);
      expect(await rent(A, line.id, '2026-01-01', -(RENT - 1))).toBe(1);
      expect(await balance(A)).toBe(1);
      await release(A);
      await credit(A, RENT - 1);
      let settled = false;
      const waiting = await as('worker', A, async (db) => {
        // As a call does it: the wallet's lock first, then the hold.
        await db.query('SELECT 1 FROM voice_wallets FOR UPDATE');
        await db.query(HOLD, [randomUUID(), RENT]);
        const second = rent(A, line.id, '2026-02-01').finally(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);
        return { second };
      });
      expect(await waiting.second).toBe(CHECK);
      expect(await balance(A)).toBe(RENT);
      await release(A);
      expect(await rent(A, line.id, '2026-02-01')).toBe(1);
    });

    it('no two paid months of a line overlap; month ends follow each other in any order; another line is free to have the same month', async () => {
      const line = await newLine(A), backwards = await newLine(A), other = await newLine(A);
      await credit(A, 100);
      expect(await rentRefusal(A, line.id, '2026-01-31')).toBe('accepted');
      for (const start of ['2026-02-01', '2026-01-30', '2026-01-01', '2026-02-27']) expect(await rentRefusal(A, line.id, start), start).toBe('voice_rent_overlap');
      for (const start of ['2026-02-28', '2026-03-31', '2026-04-30', '2025-12-31']) expect(await rentRefusal(A, line.id, start), start).toBe('accepted');
      for (const start of ['2026-04-30', '2026-01-31', '2026-03-31', '2026-02-28']) expect(await rentRefusal(A, backwards.id, start), start).toBe('accepted');
      expect(await rentRefusal(A, other.id, '2026-01-31')).toBe('accepted');
      // Two at once: the second waits for the wallet and then sees the first.
      const both = await Promise.all([rentRefusal(A, other.id, '2026-06-01'), rentRefusal(A, other.id, '2026-06-02')]);
      expect(both.sort()).toEqual(['accepted', 'voice_rent_overlap']);
    });

    it('is only for a live line of the workspace, under a key that names line and month, and from the worker', async () => {
      const line = await newLine(A), foreign = await newLine(B), gone = await newLine(A, { deleted_at: new Date() });
      await credit(A, 10 * RENT);
      const before = await balance(A);
      for (const other of [foreign.id, gone.id, randomUUID()]) expect(await rent(A, other, '2026-01-01')).toBe(FK);
      expect(await rent(A, line.id, '2026-01-01', RENT)).toBe(CHECK);
      const add = (over: Row, role: Role = 'worker', account = A) => {
        const row: Row = { kind: 'rent', amount_paise: -1, entry_key: `rent:${line.id}:2026-01-01`, line_id: line.id, period_start: '2026-01-01', ...over }, columns = Object.keys(row);
        return outcome(run(role, account, `INSERT INTO voice_wallet_ledger(${columns.join(',')}) VALUES(${columns.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row)));
      };
      const call = randomUUID();
      for (const over of [{ entry_key: `rent:${line.id}:2026-01-02` }, { entry_key: `rent:${gone.id}:2026-01-01` }, { entry_key: `staff:${randomUUID()}` }, { line_id: null }, { period_start: null },
        { call_id: call, seconds: 1, paise_per_minute: 1 }, { kind: 'call', entry_key: `call:${call}`, call_id: call, seconds: 1, paise_per_minute: 1 }]) expect(await add(over), JSON.stringify(over)).toBe(CHECK);
      for (const kind of ['credit', 'refund', 'correction', 'fee']) expect(await add({ kind, entry_key: `staff:${randomUUID()}`, line_id: null, period_start: null }), kind).toBe(DENIED);
      expect(await add({}, 'app')).toBe(DENIED);
      expect(await add({ account_id: A }, 'worker', B)).toBe(DENIED);
      expect(await balance(A)).toBe(before);
      // Paid money first, as for a call: with a payment and free credit in the wallet, rent leaves the free credit alone.
      const money = async () => (await run('worker', A, 'SELECT voice_wallet_free_credit($1)::int AS free, voice_wallet_refundable($1)::int AS refundable', [A])).rows[0] as { free: number; refundable: number };
      const start = await money(), paid = randomUUID();
      expect(start.free).toBeGreaterThan(0);
      await run('worker', A, "INSERT INTO voice_topups(id,credit_paise,charge_paise,status,provider_order_id,provider_payment_id,paid_at) VALUES($1,1000,1000,'paid',$2,$3,now())",
        [paid, `order_${code()}`, `pay_${code()}`]);
      await run('worker', A, "INSERT INTO voice_wallet_ledger(kind,amount_paise,entry_key,topup_id) VALUES('topup',1000,'topup:' || $1::text,$1::uuid)", [paid]);
      expect(await money()).toEqual({ free: start.free, refundable: start.refundable + 1000 });
      expect(await add({ amount_paise: -400 })).toBe(1);
      expect(await money()).toEqual({ free: start.free, refundable: start.refundable + 600 });
      expect(await outcome(pool.query("UPDATE voice_wallet_ledger SET amount_paise=-2 WHERE kind='rent' AND line_id=$1", [line.id]))).toBe(DENIED);
    });

    it('the price of a number is its own: set by staff, never in the past, and calls keep theirs', async () => {
      const set = (paise: number, from: Date | null, reason = REASON) => answer(run('platform', '', 'SELECT crm_platform_voice_number_price_set($1,$2,$3,$4) AS r', [paise, from, STAFF, reason]));
      const minute = 'SELECT crm_voice_minute_price(now())::int AS n', month = 'SELECT crm_voice_number_price($1)::int AS n';
      const before = (await run('app', A, minute)).rows, later = new Date(Date.now() + 86_400_000);
      expect(await set(0, null)).toBe('invalid_voice_price');
      expect(await set(RENT, new Date(Date.now() - 60_000))).toBe('voice_price_in_past');
      expect(await set(RENT, null, 'short')).toBe('reason_required');
      expect(await set(RENT, null)).toMatch(/^[0-9a-f-]{36}$/);
      expect(await set(RENT + 1, later)).toMatch(/^[0-9a-f-]{36}$/);
      for (const role of ['app', 'worker'] as const) {
        expect((await run(role, A, month, [new Date()])).rows, role).toEqual([{ n: RENT }]);
        expect((await run(role, A, month, [later])).rows, role).toEqual([{ n: RENT + 1 }]);
        expect((await run(role, A, month, [new Date('2020-01-01')])).rows, role).toEqual([{ n: null }]);
      }
      expect((await run('app', A, minute)).rows).toEqual(before);
      const listed = (await run('platform', '', 'SELECT paise::int, created_by_email, current FROM crm_platform_voice_number_prices()')).rows.filter((r) => r.created_by_email === STAFF);
      expect(listed.map((r) => [r.paise, r.current])).toEqual([[RENT + 1, false], [RENT, true]]);
      expect((await run('platform', '', 'SELECT id FROM crm_platform_voice_prices() p JOIN crm_platform_voice_number_prices() n USING (id)')).rows).toEqual([]);
    });
  });

  it('another workspace reads, changes, moves and plants nothing, as app or worker', async () => {
    const id = await request(A), line = await newLine(A);
    await link(A, code(), randomUUID());
    await declare(line.id);
    for (const table of ['voice_line_requests', 'voice_provider_accounts', 'voice_line_declarations']) {
      const rows = await all(`SELECT * FROM ${table} WHERE account_id=$1`, [A]);
      expect(rows.length, table).toBeGreaterThan(0);
      for (const role of ['app', 'worker'] as const) {
        expect((await run(role, B, `SELECT account_id FROM ${table} WHERE account_id=$1`, [A])).rows, `${table} ${role}`).toEqual([]);
        expect(await outcome(run(role, B, `DELETE FROM ${table} WHERE account_id=$1`, [A])), `${table} ${role}`).toBe(DENIED);
      }
    }
    expect(await cancel(B, id, 'owner')).toBe(0);
    expect(await step(B, id, 'checking')).toBe(0);
    expect(await outcome(run('worker', B, "UPDATE voice_provider_accounts SET kyc_status='accepted' WHERE account_id=$1", [A]))).toBe(0);
    expect(await outcome(run('app', B, "INSERT INTO voice_line_requests(account_id,label,legal_name,document_type,emergency_ack_at) VALUES($1,'a','b','gst',now())", [A]))).toBe(DENIED);
    // The platform role reaches no table, only the functions.
    for (const table of ['voice_line_requests', 'voice_provider_accounts', 'voice_line_declarations', 'voice_lines']) expect(await outcome(run('platform', '', `SELECT 1 FROM ${table}`)), table).toBe(DENIED);
    expect(await requestRow(id)).toMatchObject({ status: 'submitted' });
    expect(await cancel(A, id)).toBe(1);
  });

  it('finds the workspaces with rent to take, and those to look up at the phone company', async () => {
    const [account, other] = [randomUUID(), randomUUID()], paidTo = (line: string, days: number) =>
      run('worker', account, "UPDATE voice_lines SET rent_paid_to=(now() AT TIME ZONE 'Asia/Kolkata')::date + $2::int WHERE id=$1", [line, days]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Lines C',$3),($2,'Lines D',$3)", [account, other, ownerA]);
    try {
      const due = async () => (await run('worker', B, 'SELECT account_id FROM crm_accounts_for_voice_rent() WHERE account_id=$1', [account])).rows.length;
      const look = async () => (await run('worker', B, 'SELECT open_request FROM crm_accounts_for_voice_line_check() WHERE account_id=$1', [account])).rows.map((r) => r.open_request);
      expect([await due(), await look()]).toEqual([0, []]);
      const id = await request(account);
      expect(await look()).toEqual([]);
      expect(await link(account, code(), null)).toBe(true);
      expect(await look()).toEqual([true]);
      const line = await newLine(account);
      expect([await due(), await look()]).toEqual([0, [true]]);
      await cancel(account, id);
      expect(await look()).toEqual([false]);
      const set = (what: string, value: unknown) => run('worker', account, `UPDATE voice_lines SET ${what}=$2 WHERE id=$1`, [line.id, value]);
      for (const [days, n] of [[4, 0], [3, 1], [0, 1], [-40, 1]]) { await paidTo(line.id, days); expect(await due(), String(days)).toBe(n); }
      const isLine = async () => (await run('worker', B, 'SELECT crm_voice_number_is_line($1) AS r', [line.number])).rows[0].r;
      expect(await isLine()).toBe(true);
      await set('deleted_at', new Date());
      expect([await due(), await look(), await isLine()]).toEqual([0, [false], true]);
      await set('provider_released_at', new Date());
      expect([await look(), await isLine()]).toEqual([[], false]);
    } finally {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
    }
  });

  it('shows staff requests and lines, with the last 4 digits only', async () => {
    const forward = mobile(), line = await newLine(A, { sip_trunk_id: code() }), id = await request(A), sub = code();
    await run('app', A, "UPDATE voice_lines SET fallback='forward', forward_number=$2 WHERE id=$1", [line.id, forward]);
    await link(A, sub, null);
    await declare(line.id);
    const read = async () => (await run('platform', '', 'SELECT crm_platform_voice_lines() AS r')).rows[0].r as { requests: Row[]; lines: Row[] };
    const shown = await read(), provider = { subaccount_id: sub, compliance_id: null, kyc_status: 'unknown', checked_at: null, last_error: null };
    expect(shown.requests[0]).toMatchObject({ closed_at: null });
    expect(shown.requests.find((r) => r.id === id)).toMatchObject({ account_id: A, account_name: 'Lines A', status: 'submitted', legal_name: 'Test Traders', document_type: 'gst', provider });
    expect(shown.lines.find((r) => r.id === line.id)).toMatchObject({ account_id: A, last4: line.number.slice(-4), status: 'pending', fallback: 'forward', forward_allowed: false, provider,
      declaration: { declared_on: '2026-01-05', reference: 'REF-1', recorded_by_email: STAFF } });
    for (const secret of [line.number, forward, 'sip_trunk_id']) expect(JSON.stringify(shown)).not.toContain(secret);
    await run('worker', A, 'UPDATE voice_lines SET forward_allowed_number=forward_number WHERE id=$1', [line.id]);
    expect((await read()).lines.find((r) => r.id === line.id)).toMatchObject({ forward_allowed: true });
    await run('worker', A, 'UPDATE voice_lines SET deleted_at=now(), provider_released_at=now() WHERE id=$1', [line.id]);
    expect((await read()).lines.find((r) => r.id === line.id)).toBeUndefined();
    await cancel(A, id);
    const closed = (await read()).requests.map((r) => r.closed_at !== null);
    expect(closed).toEqual([...closed].sort());
  });

  it('the staff list accepts the new kinds, and every new check covers the old rows', async () => {
    const ref = `test:${randomUUID()}`, insert = 'INSERT INTO billing_reconciliation_items(kind,source_ref) VALUES($1,$2)';
    for (const kind of ['line_left', 'line_rent_unpaid', 'line_provider_mismatch', 'wallet_left', 'topup_dispute', 'event_error']) expect(await outcome(run('worker', A, insert, [kind, ref])), kind).toBe(1);
    expect(await outcome(run('worker', A, insert, ['line_other', ref]))).toBe(CHECK);
    await all('DELETE FROM billing_reconciliation_items WHERE source_ref=$1', [ref]);
    expect(await all(`SELECT conrelid::regclass::text || '.' || conname AS name FROM pg_constraint WHERE NOT convalidated
      AND conrelid = ANY(ARRAY['voice_lines','voice_calls','voice_wallet_ledger','billing_reconciliation_items','voice_line_requests','voice_provider_accounts','voice_line_declarations']::regclass[])`)).toEqual([]);
  });

  it('a purge takes requests, ids, declarations and rent with the workspace', async () => {
    const account = randomUUID();
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Lines E',$2)", [account, ownerA]);
    const id = await request(account), line = await newLine(account);
    await move(id, 'checking');
    await step(account, id, 'approved');
    expect(await step(account, id, 'connected', line.id)).toBe(1);
    await link(account, code(), randomUUID());
    await declare(line.id);
    await credit(account, RENT);
    expect(await rent(account, line.id, '2026-01-01')).toBe(1);
    await all("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now()-interval '31 days',now()-interval '1 day')", [account]);
    expect((await run('worker', account, "SELECT crm_workspace_purge_finish($1,'{}'::jsonb,0) AS refused", [account])).rows).toEqual([{ refused: null }]);
    for (const table of ['accounts WHERE id', ...['voice_lines', 'voice_line_requests', 'voice_provider_accounts', 'voice_line_declarations', 'voice_wallet_ledger'].map((t) => `${t} WHERE account_id`)])
      expect((await one(`SELECT count(*)::int AS n FROM ${table}=$1`, [account])).n, table).toBe(0);
    await all('DELETE FROM workspace_purges WHERE account_id=$1', [account]);
  });

  it('each function runs for its own role only', async () => {
    const names = { platform: ['crm_platform_voice_declaration_set', 'crm_platform_voice_line_request_set', 'crm_platform_voice_lines', 'crm_platform_voice_number_price_set', 'crm_platform_voice_number_prices',
      'crm_platform_voice_provider_link'], worker: ['crm_accounts_for_voice_line_check', 'crm_accounts_for_voice_rent', 'crm_voice_number_is_line'],
      trigger: ['voice_line_requests_guard', 'voice_lines_release_owner', 'voice_rent_entry_check'] };
    const { rows } = await pool.query(`SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
        ARRAY(SELECT r FROM unnest(ARRAY['app','auth','worker','platform']) r WHERE has_function_privilege('bodhinox_' || r, p.oid, 'EXECUTE')) AS roles,
        has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
      FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname = ANY($1::text[]) ORDER BY 1`, [[...Object.values(names).flat(), 'crm_voice_number_price']]);
    const common = { config: ['search_path=public, pg_temp'], everyone: false };
    expect(rows).toEqual([
      ...names.platform.map((name) => ({ name, ...common, definer: true, roles: ['platform'] })), ...names.worker.map((name) => ({ name, ...common, definer: true, roles: ['worker'] })),
      ...names.trigger.map((name) => ({ name, ...common, definer: false, roles: [] })), { name: 'crm_voice_number_price', ...common, definer: false, roles: ['app', 'worker'] },
    ].sort((x, y) => (x.name < y.name ? -1 : 1)));
  });
});
