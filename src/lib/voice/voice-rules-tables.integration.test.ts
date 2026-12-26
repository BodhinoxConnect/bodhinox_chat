// ca3-d1: the do-not-call list, complaints, the accepted terms and the sector answer on a real PostgreSQL (prisma/migrations/20270421100500_voice_dnc
// and the two after it): who in a workspace may do what, what never changes, what is left after a call, a contact or a workspace is gone, and
// workspace isolation in all of it. The numbers are invented.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { callerSpellings } from './caller-number';

const connectionString = process.env.TEST_DATABASE_URL;
const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const NUMBER = '919000012345', OTHER = '919811100022';
type Role = 'app' | 'worker' | 'platform' | 'table_owner';
type Member = 'owner' | 'admin' | 'agent' | 'viewer';
type Row = Record<string, unknown>;
const people: Record<Member, string> = { owner: ownerA, admin: adminA, agent: agentA, viewer: viewerA };
const TABLES = ['voice_dnc_entries', 'voice_complaints', 'voice_terms_acceptances'] as const;

let pool: pg.Pool, tableOwner: string;
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Row[];
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const userOf = (account: string, member: Member) => (account === B ? ownerB : people[member]);

/** Runs as a constrained role inside one workspace, as withTenant does; row security applies. Commits unless it throws. */
async function run(role: Role, account: string, sql: string, params: unknown[] = [], member: Member = 'admin'): Promise<pg.QueryResult> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL ROLE ${role === 'table_owner' ? pg.escapeIdentifier(tableOwner) : `bodhinox_${role}`}`);
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.account_role',$3,true)",
      role === 'app' ? [account, userOf(account, member), member] : [role === 'worker' ? account : '', '', '']);
    const result = await db.query(sql, params);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
/** The PostgreSQL error code, or the number of rows the statement touched. */
const outcome = (promise: Promise<pg.QueryResult>) => promise.then((r) => r.rowCount, (error: { code?: string }) => error.code ?? String(error));
const DENIED = '42501', FK = '23503', UNIQUE = '23505', CHECK = '23514', REFUSED = '22023', MISSING = '23502';

const insert = (table: string, row: Row): [string, unknown[]] =>
  [`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row)];
const NEW_CALL = `INSERT INTO voice_calls(channel,direction,status,livekit_call_id,max_call_seconds,ended_at,contact_id,remote_phone)
  VALUES('pstn','inbound','missed',$1,300,now(),$2,$3) RETURNING id`;
const newCall = async (account: string, contact: string | null = null) =>
  (await run('worker', account, NEW_CALL, [randomUUID(), contact, contact ? null : NUMBER])).rows[0].id as string;
const deleteCall = (account: string, id: string) => outcome(run('worker', account, 'DELETE FROM voice_calls WHERE id=$1', [id]));

/** As staff of the workspace do it. */
const add = (over: Row = {}, member: Member = 'admin', account = A) =>
  outcome(run('app', account, ...insert('voice_dnc_entries', { phone_number: NUMBER, source: 'staff', created_by: userOf(account, member), ...over }), member));
/** As the worker does it for a call; the id. */
const heard = async (account: string, over: Row = {}) => {
  const [sql, values] = insert('voice_dnc_entries', { phone_number: NUMBER, source: 'voice', ...over });
  return (await run('worker', account, `${sql} RETURNING id`, values)).rows[0].id as string;
};
/** As a console function does it: the table's owner, in no workspace. Row security can bind it too. */
const asOwner = (sql: string, params: unknown[]) => run('table_owner', '', sql, params);
const planted = async (table: string, row: Row) => (await asOwner(`${insert(table, row)[0]} RETURNING id`, Object.values(row))).rows[0].id as string;
const remove = (id: string, member: Member = 'admin', account = A, by = userOf(account, member)) =>
  outcome(run('app', account, 'UPDATE voice_dnc_entries SET removed_at=now(), removed_by=$2 WHERE id=$1', [id, by], member));
/** Without a WHERE no row has to be read first: only the policy for the change itself stands in the way. */
const REMOVE_ALL = 'UPDATE voice_dnc_entries SET removed_at=now(), removed_by=app_user_id()', CLOSE_ALL = "UPDATE voice_complaints SET closed_at=now(), result='solved'";
const STRANGERS = [['agent', A], ['viewer', A], ['owner', B]] as const;
const erase = (account: string, number = NUMBER) => outcome(run('worker', account, 'UPDATE voice_dnc_entries SET erased_at=now() WHERE phone_number=$1', [number]));
const entry = (id: string) => one('SELECT phone_number, source, call_id, created_by, removed_at, removed_by, erased_at FROM voice_dnc_entries WHERE id=$1', [id]);
/** What the check before a call out will ask, as the worker. */
const listed = async (account: string, number = NUMBER) =>
  (await run('worker', account, 'SELECT 1 FROM voice_dnc_entries WHERE phone_number=$1 AND removed_at IS NULL', [number])).rowCount === 1;
const shown = async (account: string, member: Member = 'admin') =>
  (await run('app', account, 'SELECT id FROM voice_dnc_entries', [], member)).rows.map((r) => r.id as string);

const complain = (over: Row = {}, member: Member = 'admin', account = A) =>
  outcome(run('app', account, ...insert('voice_complaints', { kind: 'unwanted_call', source: 'caller', created_by: userOf(account, member), ...over }), member));
const close = (id: string, member: Member = 'admin', account = A, set = "closed_at=now(), result='solved'") =>
  outcome(run('app', account, `UPDATE voice_complaints SET ${set} WHERE id=$1`, [id], member));
const accept = (version: string, member: Member = 'owner', account = A, over: Row = {}) =>
  outcome(run('app', account, ...insert('voice_terms_acceptances', { version, accepted_by: userOf(account, member), ...over }), member));

describe.skipIf(!connectionString)('Do-not-call list, complaints and terms on PostgreSQL (ca3-d1)', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 6 });
    if (!/test/i.test((await one('SELECT current_database() AS name')).name as string)) throw new Error('Requires an isolated test database');
    tableOwner = (await one("SELECT tableowner AS name FROM pg_tables WHERE tablename='voice_dnc_entries'")).name as string;
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Rules test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, adminA, agentA, viewerA, ownerB]]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Rules A',$2),($3,'Rules B',$4)", [A, ownerA, B, ownerB]);
    await all("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')",
      [A, ownerA, adminA, agentA, viewerA, B, ownerB]);
  });
  afterEach(async () => {
    for (const table of [...TABLES, 'voice_line_requests', 'voice_calls']) await all(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
  });
  afterAll(async () => {
    try {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, adminA, agentA, viewerA, ownerB]]);
    } finally {
      await pool?.end();
    }
  });

  describe('the do-not-call list', () => {
    it('an admin adds any number, an agent only from a call, a viewer none, and each in their own name', async () => {
      const call = await newCall(A);
      expect(await add({ call_id: call }, 'viewer')).toBe(DENIED);
      expect(await add({}, 'agent')).toBe(DENIED);
      expect(await add({ call_id: call }, 'agent')).toBe(1);
      expect(await add({ phone_number: OTHER })).toBe(1);
      expect(await add({ phone_number: '12025550123' }, 'owner')).toBe(1);
      for (const created_by of [ownerA, null]) expect(await add({ phone_number: '919999999999', created_by }), String(created_by)).toBe(DENIED);
      expect(await all('SELECT phone_number, source, call_id, created_by, removed_at, erased_at FROM voice_dnc_entries WHERE account_id=$1 ORDER BY phone_number DESC', [A])).toEqual([
        { phone_number: OTHER, source: 'staff', call_id: null, created_by: adminA, removed_at: null, erased_at: null },
        { phone_number: NUMBER, source: 'staff', call_id: call, created_by: agentA, removed_at: null, erased_at: null },
        { phone_number: '12025550123', source: 'staff', call_id: null, created_by: ownerA, removed_at: null, erased_at: null },
      ]);
    });

    it('nobody in the workspace can say the caller or our staff did it, or write a time, and only admins read it', async () => {
      for (const source of ['voice', 'key', 'complaint', 'other']) expect(await add({ source }), source).toBe(DENIED);
      for (const over of [{ erased_at: new Date() }, { created_at: new Date() }, { removed_at: new Date() }, { id: randomUUID() }, { account_id: A }]) expect(await add(over), JSON.stringify(over)).toBe(DENIED);
      const id = await heard(A);
      for (const member of ['owner', 'admin'] as const) expect(await shown(A, member), member).toEqual([id]);
      for (const member of ['agent', 'viewer'] as const) expect(await shown(A, member), member).toEqual([]);
      for (const set of ['erased_at=now()', "source='staff'", `phone_number='${OTHER}'`, 'call_id=NULL', 'created_at=now()', 'created_by=NULL'])
        expect(await outcome(run('app', A, `UPDATE voice_dnc_entries SET ${set} WHERE id=$1`, [id], 'owner')), set).toBe(DENIED);
      expect(await outcome(run('app', A, 'DELETE FROM voice_dnc_entries', [], 'owner'))).toBe(DENIED);
    });

    it('takes a number in its one spelling only, from every role', async () => {
      const add = (phone_number: string | null) => outcome(run('worker', A, ...insert('voice_dnc_entries', { phone_number, source: 'key' })));
      for (const wrong of ['', '0', '123456', '1234567890123456', '09000012345', '+919000012345', '00919000012345', '9109000012345', '91 9000012345', `${NUMBER}\n`, 'anonymous'])
        expect(await add(wrong), JSON.stringify(wrong)).toBe(CHECK);
      expect(await add(null)).toBe(MISSING);
      expect(await outcome(pool.query(...insert('voice_dnc_entries', { account_id: A, phone_number: '9109000012345', source: 'complaint' })))).toBe(CHECK);
      // The form the app makes of each way to write it is taken, and is the same entry.
      for (const [index, written] of [NUMBER, '9109000012345', '00919000012345'].entries()) expect(await add(callerSpellings(written)[0]), written).toBe(index ? UNIQUE : 1);
      // Only India has the second spelling: in Italy the zero makes another number.
      for (const italian of ['393461234567', '3903461234567']) expect(await add(italian), italian).toBe(1);
      for (const source of ['sms', '', null]) expect(await outcome(pool.query(...insert('voice_dnc_entries', { account_id: A, phone_number: OTHER, source })))).toBe(source === null ? MISSING : CHECK);
      expect(await outcome(pool.query(...insert('voice_dnc_entries', { account_id: A, phone_number: OTHER, source: 'voice', created_by: agentA })))).toBe(CHECK);
    });

    it('holds a number once while it counts, also at the same moment, and once per workspace', async () => {
      const quiet = async (account: string) => { const [sql, values] = insert('voice_dnc_entries', { phone_number: NUMBER, source: 'voice' }); return outcome(run('worker', account, `${sql} ON CONFLICT DO NOTHING`, values)); };
      expect((await Promise.all([quiet(A), quiet(A), quiet(A)])).map(Number).sort()).toEqual([0, 0, 1]);
      expect(await add()).toBe(UNIQUE);
      expect(await quiet(B)).toBe(1);
      const [id] = await shown(A);
      expect(await remove(id)).toBe(1);
      expect([await listed(A), await listed(B)]).toEqual([false, true]);
      expect(await quiet(A)).toBe(1);
      expect(await listed(A)).toBe(true);
      // An agent cannot read the list, but learns whether a row was made.
      const call_id = await newCall(A);
      for (const [phone_number, made] of [[NUMBER, 0], [OTHER, 1]] as const) {
        const [sql, values] = insert('voice_dnc_entries', { phone_number, source: 'staff', call_id, created_by: agentA });
        expect(await outcome(run('app', A, `${sql} ON CONFLICT DO NOTHING`, values, 'agent')), phone_number).toBe(made);
        for (const tail of ['ON CONFLICT (account_id, phone_number) WHERE removed_at IS NULL DO NOTHING', 'ON CONFLICT DO NOTHING RETURNING id'])
          expect(await outcome(run('app', A, `${sql} ${tail}`, values, 'agent')), tail).toBe(DENIED);
      }
    });

    it('an admin takes an entry out once, in their own name, at the time of the database', async () => {
      const id = await heard(A);
      for (const member of ['agent', 'viewer'] as const) expect(await remove(id, member), member).toBe(0);
      for (const [member, account] of STRANGERS) expect(await outcome(run('app', account, REMOVE_ALL, [], member)), member).toBe(0);
      expect(await remove(id, 'admin', A, ownerA)).toBe(DENIED);
      expect(await outcome(run('app', A, 'UPDATE voice_dnc_entries SET removed_at=now() WHERE id=$1', [id]))).toBe(DENIED);
      expect(await outcome(run('app', A, 'UPDATE voice_dnc_entries SET removed_by=$2 WHERE id=$1', [id, adminA]))).toBe(DENIED);
      expect(await listed(A)).toBe(true);
      expect(await outcome(run('app', A, "UPDATE voice_dnc_entries SET removed_at='2020-01-01', removed_by=$2 WHERE id=$1", [id, adminA]))).toBe(1);
      expect(await one("SELECT removed_by, removed_at > now() - interval '5 minutes' AS now FROM voice_dnc_entries WHERE id=$1", [id])).toEqual({ removed_by: adminA, now: true });
      expect(await listed(A)).toBe(false);
      expect(await remove(id, 'owner')).toBe(0);
    });

    it('an entry of our staff after a complaint stays, whatever the workspace tries', async () => {
      const id = await planted('voice_dnc_entries', { account_id: A, phone_number: NUMBER, source: 'complaint' });
      expect(await shown(A)).toEqual([id]);
      for (const member of ['admin', 'owner'] as const) expect(await remove(id, member), member).toBe(0);
      expect(await listed(A)).toBe(true);
      // The console's functions run as the table's owner; the trigger lets them, and says when.
      expect(await outcome(asOwner('UPDATE voice_dnc_entries SET removed_at=now() WHERE id=$1', [id]))).toBe(1);
      expect(await listed(A)).toBe(false);
    });

    it('nothing else of it ever changes, for the owner of the table neither, and a removed one never counts again', async () => {
      const call = await newCall(A), id = await heard(A, { call_id: call }), later = await newCall(A);
      const set = (what: string) => outcome(pool.query(`UPDATE voice_dnc_entries SET ${what} WHERE id=$1`, [id]));
      const fixed = [`phone_number='${OTHER}'`, "source='staff'", `created_by='${adminA}'`, "created_at='2020-01-01'", `account_id='${B}'`, 'id=gen_random_uuid()', `call_id='${later}'`];
      for (const what of fixed) expect(await set(what), what).toBe(REFUSED);
      expect(await set(`removed_by='${adminA}'`)).toBe(CHECK);
      expect(await remove(id)).toBe(1);
      for (const what of [...fixed, 'removed_at=NULL, removed_by=NULL', "removed_at='2020-01-01'", 'removed_by=NULL', `removed_by='${ownerA}'`]) expect(await set(what), what).toBe(REFUSED);
      expect(await entry(id)).toMatchObject({ phone_number: NUMBER, source: 'voice', call_id: call, removed_by: adminA });
    });

    it('an erased one goes on counting without its call, the worker finds it, and the workspace never sees it again', async () => {
      const gone = await heard(A, { call_id: await newCall(A) });
      expect(await remove(gone)).toBe(1);
      const id = await heard(A, { call_id: await newCall(A) });
      expect(await erase(A)).toBe(2);
      const first = await entry(id);
      expect(first).toMatchObject({ phone_number: NUMBER, call_id: null, removed_at: null, erased_at: expect.any(Date) });
      expect(await entry(gone)).toMatchObject({ call_id: null, removed_by: adminA, erased_at: expect.any(Date) });
      expect(await shown(A, 'owner')).toEqual([]);
      expect(await listed(A)).toBe(true);
      expect(await remove(id, 'owner')).toBe(0);
      // Without reading it, too.
      expect(await outcome(run('app', A, REMOVE_ALL, [], 'owner'))).toBe(0);
      const [sql, values] = insert('voice_dnc_entries', { phone_number: NUMBER, source: 'staff', created_by: adminA });
      expect(await outcome(run('app', A, `${sql} ON CONFLICT DO NOTHING`, values))).toBe(0);
      // Twice is no error, and the first time stands.
      expect(await erase(A)).toBe(2);
      expect(await entry(id)).toEqual(first);
      expect(await outcome(run('worker', A, 'UPDATE voice_dnc_entries SET erased_at=NULL WHERE id=$1', [id]))).toBe(REFUSED);
      expect(await outcome(pool.query('UPDATE voice_dnc_entries SET erased_at=NULL WHERE id=$1', [id]))).toBe(REFUSED);
    });

    it('the worker adds, hides, and deletes only what no longer counts', async () => {
      const id = await heard(A);
      for (const set of ['removed_at=now()', "source='key'", `phone_number='${OTHER}'`, 'call_id=NULL']) expect(await outcome(run('worker', A, `UPDATE voice_dnc_entries SET ${set}`)), set).toBe(DENIED);
      for (const over of [{ created_by: adminA }, { removed_at: new Date() }, { erased_at: new Date() }, { created_at: new Date() }])
        expect(await outcome(run('worker', A, ...insert('voice_dnc_entries', { phone_number: OTHER, source: 'voice', ...over }))), JSON.stringify(over)).toBe(DENIED);
      for (const source of ['staff', 'complaint', 'sms']) expect(await outcome(run('worker', A, ...insert('voice_dnc_entries', { phone_number: OTHER, source }))), source).toBe(DENIED);
      const clean = () => outcome(run('worker', A, 'DELETE FROM voice_dnc_entries'));
      expect(await clean()).toBe(0);
      await erase(A);
      expect(await clean()).toBe(0);
      expect(await listed(A)).toBe(true);
      await all('UPDATE voice_dnc_entries SET removed_at=now() WHERE id=$1', [id]);
      expect(await clean()).toBe(1);
    });

    it('no refusal names the number, for either role', async () => {
      await heard(A);
      for (const [role, phone_number, source] of [['worker', NUMBER, 'voice'], ['worker', `0${NUMBER}`, 'voice'], ['app', NUMBER, 'staff'], ['app', NUMBER, 'voice'], ['app', `0${NUMBER}`, 'staff']] as const) {
        const said = await run(role, A, ...insert('voice_dnc_entries', { phone_number, source, ...(role === 'app' && { created_by: adminA }) }))
          .then(() => 'accepted', (error: Error) => JSON.stringify({ ...error, text: `${error.message} ${error.stack}` }));
        expect(said).toMatch(/voice_dnc_entries/);
        expect(said).not.toContain(NUMBER);
      }
    });
  });

  describe('complaints', () => {
    it('an admin records one in their own name and closes it once; nobody else sees or adds one', async () => {
      const call = await newCall(A);
      for (const member of ['agent', 'viewer'] as const) expect(await complain({ call_id: call }, member), member).toBe(DENIED);
      for (const created_by of [ownerA, null]) expect(await complain({ created_by })).toBe(DENIED);
      for (const over of [{ by_staff: true }, { by_staff: false }, { closed_at: new Date(), result: 'solved' }, { created_at: new Date() }]) expect(await complain(over), JSON.stringify(over)).toBe(DENIED);
      for (const over of [{ kind: 'rude' }, { source: 'phone' }]) expect(await complain(over), JSON.stringify(over)).toBe(CHECK);
      expect(await complain({ call_id: call })).toBe(1);
      const row = await one('SELECT * FROM voice_complaints WHERE account_id=$1', [A]), id = row.id as string;
      expect(row).toEqual({ id, account_id: A, kind: 'unwanted_call', source: 'caller', by_staff: false, call_id: call, created_by: adminA, created_at: expect.any(Date), closed_at: null, result: null });
      expect((await run('app', A, 'SELECT id FROM voice_complaints', [], 'owner')).rows).toEqual([{ id }]);
      for (const member of ['agent', 'viewer'] as const) {
        expect((await run('app', A, 'SELECT id FROM voice_complaints', [], member)).rows, member).toEqual([]);
        expect(await close(id, member), member).toBe(0);
      }
      for (const [member, account] of STRANGERS) expect(await outcome(run('app', account, CLOSE_ALL, [], member)), member).toBe(0);
      expect(await close(id, 'admin', A, 'closed_at=now()')).toBe(CHECK);
      expect(await close(id, 'admin', A, "result='solved'")).toBe(DENIED);
      expect(await close(id, 'admin', A, "closed_at=now(), result='paid'")).toBe(CHECK);
      for (const set of ['by_staff=true', "kind='other'", "source='other'", 'call_id=NULL', 'created_by=NULL']) expect(await close(id, 'owner', A, set), set).toBe(DENIED);
      expect(await close(id, 'admin', A, "closed_at='2020-01-01', result='not_true'")).toBe(1);
      expect(await one("SELECT result, closed_at > now() - interval '5 minutes' AS now FROM voice_complaints WHERE id=$1", [id])).toEqual({ result: 'not_true', now: true });
      expect(await close(id, 'owner')).toBe(0);
      expect(await outcome(run('app', A, 'DELETE FROM voice_complaints', [], 'owner'))).toBe(DENIED);
    });

    it('one of our staff is seen by the admins, and closed by our staff only', async () => {
      expect(await outcome(pool.query(...insert('voice_complaints', { account_id: A, kind: 'other', source: 'operator', by_staff: true, created_by: adminA })))).toBe(CHECK);
      const id = await planted('voice_complaints', { account_id: A, kind: 'unwanted_call', source: 'operator', by_staff: true });
      expect((await run('app', A, 'SELECT id, by_staff FROM voice_complaints')).rows).toEqual([{ id, by_staff: true }]);
      for (const member of ['admin', 'owner'] as const) expect(await close(id, member), member).toBe(0);
      expect(await outcome(asOwner("UPDATE voice_complaints SET closed_at=now(), result='solved' WHERE id=$1", [id]))).toBe(1);
    });

    it('nothing else of it ever changes, for the owner of the table neither, and a closed one stays closed', async () => {
      const call = await newCall(A), later = await newCall(A);
      await complain({ call_id: call });
      const id = (await one('SELECT id FROM voice_complaints WHERE account_id=$1', [A])).id as string;
      const set = (what: string) => outcome(pool.query(`UPDATE voice_complaints SET ${what} WHERE id=$1`, [id]));
      const fixed = ["kind='other'", "source='other'", 'by_staff=true, created_by=NULL', `created_by='${ownerA}'`, "created_at='2020-01-01'", `account_id='${B}'`, 'id=gen_random_uuid()', `call_id='${later}'`];
      for (const what of fixed) expect(await set(what), what).toBe(REFUSED);
      expect(await close(id)).toBe(1);
      for (const what of [...fixed, 'closed_at=NULL, result=NULL', "result='not_ours'", "closed_at='2020-01-01'"]) expect(await set(what), what).toBe(REFUSED);
    });

    it('the worker has no way to them', async () => {
      await complain();
      for (const sql of ['SELECT 1 FROM voice_complaints', "UPDATE voice_complaints SET result='solved'", 'DELETE FROM voice_complaints', "INSERT INTO voice_complaints(kind,source) VALUES('other','other')"])
        expect(await outcome(run('worker', A, sql)), sql).toBe(DENIED);
    });
  });

  it('the terms: an owner accepts a version once, in their own name; admins and the worker read it, and it never changes', async () => {
    for (const member of ['admin', 'agent', 'viewer'] as const) expect(await accept('2027-01', member), member).toBe(DENIED);
    for (const over of [{ accepted_by: adminA }, { accepted_by: null }, { accepted_at: new Date('2020-01-01') }, { account_id: A }]) expect(await accept('2027-01', 'owner', A, over), JSON.stringify(over)).toBe(DENIED);
    for (const version of ['', 'x'.repeat(41), '2027 01', '2027-01\n', 'a/b']) expect(await accept(version), JSON.stringify(version)).toBe(CHECK);
    expect(await accept('2027-01')).toBe(1);
    expect(await accept('2027-01')).toBe(UNIQUE);
    expect(await accept('2027-02')).toBe(1);
    const read = (role: Role, member: Member = 'admin', account = A) => run(role, account, 'SELECT version, accepted_by FROM voice_terms_acceptances ORDER BY version', [], member).then((r) => r.rows);
    const rows = ['2027-01', '2027-02'].map((version) => ({ version, accepted_by: ownerA }));
    expect([await read('app'), await read('app', 'owner'), await read('worker')]).toEqual([rows, rows, rows]);
    for (const member of ['agent', 'viewer'] as const) expect(await read('app', member), member).toEqual([]);
    for (const role of ['app', 'worker'] as const) for (const sql of ["UPDATE voice_terms_acceptances SET version='x'", 'UPDATE voice_terms_acceptances SET accepted_at=now()', 'DELETE FROM voice_terms_acceptances'])
      expect(await outcome(run(role, A, sql, [], 'owner')), `${role} ${sql}`).toBe(DENIED);
    expect(await outcome(run('worker', A, ...insert('voice_terms_acceptances', { version: 'x', accepted_by: ownerA })))).toBe(DENIED);
  });

  it('the sector answer comes with the request for a number, is empty when not given, and is never written later', async () => {
    const request = (over: Row) => run('app', A, ...insert('voice_line_requests', { label: 'Front desk', legal_name: 'Test Traders', document_type: 'gst', emergency_ack_at: new Date(), created_by: adminA, ...over }));
    const read = async () => (await run('app', A, 'SELECT not_regulated_at IS NOT NULL AS answered FROM voice_line_requests')).rows;
    expect(await outcome(request({}))).toBe(1);
    expect(await read()).toEqual([{ answered: false }]);
    expect((await run('worker', A, 'SELECT not_regulated_at FROM voice_line_requests')).rows).toEqual([{ not_regulated_at: null }]);
    for (const role of ['app', 'worker'] as const) expect(await outcome(run(role, A, 'UPDATE voice_line_requests SET not_regulated_at=now()', [], 'owner')), role).toBe(DENIED);
    await all('DELETE FROM voice_line_requests WHERE account_id=$1', [A]);
    expect(await outcome(request({ not_regulated_at: new Date() }))).toBe(1);
    expect(await read()).toEqual([{ answered: true }]);
  });

  it('deleting a call leaves its entries and complaints, open and done, without the call', async () => {
    const call = await newCall(A), other = await newCall(A);
    const removed = await heard(A, { call_id: call });
    await remove(removed);
    const live = await heard(A, { call_id: call, source: 'key' }), kept = await heard(A, { call_id: other, phone_number: OTHER });
    for (const call_id of [call, call, other]) expect(await complain({ call_id })).toBe(1);
    const [closed] = await all('SELECT id FROM voice_complaints WHERE call_id=$1 LIMIT 1', [call]);
    expect(await close(closed.id as string)).toBe(1);
    expect(await deleteCall(A, call)).toBe(1);
    for (const id of [removed, live]) expect(await entry(id)).toMatchObject({ phone_number: NUMBER, call_id: null });
    expect(await listed(A)).toBe(true);
    expect(await entry(kept)).toMatchObject({ call_id: other });
    expect((await all('SELECT call_id FROM voice_complaints WHERE account_id=$1', [A])).map((r) => r.call_id).sort()).toEqual([other, null, null].sort());
  });

  it('merging two contacts leaves the list and the complaints as they are', async () => {
    const contact = async (phone: string) => (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, phone, 'Rules test'])).id as string;
    const keep = await contact(''), merged = await contact(NUMBER);
    try {
      const call = await newCall(A, merged);
      await heard(A, { call_id: call });
      await complain({ call_id: call });
      const rows = async () => [await all('SELECT * FROM voice_dnc_entries WHERE account_id=$1', [A]), await all('SELECT * FROM voice_complaints WHERE account_id=$1', [A])];
      const before = await rows(), merge = () => run('app', A, 'SELECT crm_merge_contacts($1,$2,true) AS r', [keep, merged]);
      // The merge refuses to run at all for an owner that row security binds (20270221600000).
      if ((await one("SELECT r.rolsuper OR r.rolbypassrls AS free FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.proname='crm_merge_contacts'")).free) {
        expect((await merge()).rows[0].r).not.toHaveProperty('error');
        expect(await one('SELECT contact_id FROM voice_calls WHERE id=$1', [call])).toEqual({ contact_id: keep });
      } else expect(await outcome(merge())).toBe(DENIED);
      expect(await rows()).toEqual(before);
    } finally {
      await all('DELETE FROM contacts WHERE id=ANY($1::uuid[])', [[keep, merged]]);
    }
  });

  it('another workspace reads, changes and plants nothing, as app or worker, and cannot point to a call that is not its own', async () => {
    const call = await newCall(A), id = await heard(A, { call_id: call });
    await complain({ call_id: call });
    await accept('2027-01');
    const complaint = (await one('SELECT id FROM voice_complaints WHERE account_id=$1', [A])).id as string;
    for (const table of TABLES) {
      expect(await all(`SELECT 1 FROM ${table} WHERE account_id=$1`, [A]), table).toHaveLength(1);
      expect((await run('app', B, `SELECT * FROM ${table}`, [], 'owner')).rows, table).toEqual([]);
      if (table !== 'voice_complaints') expect((await run('worker', B, `SELECT * FROM ${table}`)).rows, table).toEqual([]);
      expect(await outcome(run('platform', '', `SELECT 1 FROM ${table}`)), table).toBe(DENIED);
    }
    expect(await remove(id, 'owner', B)).toBe(0);
    expect(await close(complaint, 'owner', B)).toBe(0);
    expect(await erase(B)).toBe(0);
    expect(await outcome(run('worker', B, 'DELETE FROM voice_dnc_entries WHERE id=$1', [id]))).toBe(0);
    expect(await listed(B)).toBe(false);
    expect(await add({ call_id: call }, 'owner', B)).toBe(FK);
    expect(await complain({ call_id: call }, 'owner', B)).toBe(FK);
    await expect(heard(B, { call_id: call })).rejects.toMatchObject({ code: FK });
    // Without a workspace there is no row and no write.
    expect((await run('worker', '', 'SELECT 1 FROM voice_dnc_entries')).rows).toEqual([]);
    await expect(heard('')).rejects.toMatchObject({ code: DENIED });
    // The same number in both: removing or erasing it in one leaves the other.
    expect(await add({}, 'owner', B)).toBe(1);
    expect(await remove((await shown(B, 'owner'))[0], 'owner', B)).toBe(1);
    expect([await listed(A), await listed(B)]).toEqual([true, false]);
    expect(await entry(id)).toMatchObject({ call_id: call, removed_at: null, erased_at: null });
  });

  it('a purge takes all of it with the workspace, the entries that still count too', async () => {
    const account = randomUUID();
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Rules C',$2)", [account, ownerA]);
    const call = await newCall(account);
    const removed = await heard(account, { call_id: call });
    expect(await remove(removed, 'admin', account)).toBe(1);
    await heard(account, { call_id: call });
    expect(await complain({ call_id: call }, 'admin', account)).toBe(1);
    expect(await accept('2027-01', 'owner', account)).toBe(1);
    await all("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now()-interval '31 days',now()-interval '1 day')", [account]);
    expect((await run('worker', account, "SELECT crm_workspace_purge_finish($1,'{}'::jsonb,0) AS refused", [account])).rows).toEqual([{ refused: null }]);
    for (const table of ['accounts WHERE id', ...['voice_calls', ...TABLES].map((t) => `${t} WHERE account_id`)])
      expect((await one(`SELECT count(*)::int AS n FROM ${table}=$1`, [account])).n, table).toBe(0);
    await all('DELETE FROM workspace_purges WHERE account_id=$1', [account]);
  });

  it('the two triggers are on, run for nobody else, every check covers every row, and deleting a call finds its entries by an index', async () => {
    expect(await all(`SELECT p.proname AS name, t.tgenabled AS on, p.prosecdef AS definer, p.proconfig AS config, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
      FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE NOT t.tgisinternal AND t.tgrelid = ANY($1::regclass[]) ORDER BY 1`, [TABLES])).toEqual(
      ['voice_complaints_guard', 'voice_dnc_entries_guard'].map((name) => ({ name, on: 'O', definer: false, config: ['search_path=public, pg_temp'], everyone: false })));
    expect(await all("SELECT conname FROM pg_constraint WHERE NOT convalidated AND conrelid = ANY($1::regclass[])", [[...TABLES, 'voice_line_requests']])).toEqual([]);
    expect(await all("SELECT pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indisvalid AND indexrelid = to_regclass('voice_dnc_entries_call_idx')"))
      .toEqual([{ def: expect.stringContaining('(account_id, call_id) WHERE (call_id IS NOT NULL)') }]);
  });
});
