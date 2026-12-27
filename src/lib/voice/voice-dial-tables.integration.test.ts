// ca3-c: the calls the AI is to make on a real PostgreSQL (prisma/migrations/20270421101000_voice_call_requests and the five after it): that
// nobody can plant one, what the worker may change, one live call per number, which ones are due, what is left after a call, a contact, a line
// or a workspace is gone, and workspace isolation in all of it. The numbers are invented.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const connectionString = process.env.TEST_DATABASE_URL;
const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const NUMBER = '919000012345', OTHER = '919811100022';
type Role = 'app' | 'worker' | 'platform' | 'auth';
type Row = Record<string, unknown>;

let pool: pg.Pool;
let contactA = '', contactB = '', lineA = '', lineB = '';
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Row[];
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];

/** Runs as a constrained role inside one workspace, as withTenant does; row security applies. Commits unless it throws. `before` runs as the superuser and is undone. */
async function run(role: Role, account: string, sql: string, params: unknown[] = [], { member = 'owner', before = '' } = {}): Promise<pg.QueryResult> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    if (before) await db.query(before);
    await db.query(`SET LOCAL ROLE bodhinox_${role}`);
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.account_role',$3,true)",
      role === 'app' ? [account, account === B ? ownerB : ownerA, member] : [account, '', '']);
    const result = await db.query(sql, params);
    await db.query(before ? 'ROLLBACK' : 'COMMIT');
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
const DENIED = '42501', FK = '23503', UNIQUE = '23505', CHECK = '23514', REFUSED = '22023';

const insert = (table: string, row: Row): [string, unknown[]] =>
  [`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row)];
const planted = async (table: string, row: Row) => (await one(...insert(table, row))).id as string;
const newContact = (account: string, phone = '') => planted('contacts', { account_id: account, user_id: account === B ? ownerB : ownerA, phone, name: 'Dial test' });
const newLine = (account: string, phone_number: string, over: Row = {}) => planted('voice_lines', { account_id: account, label: 'Dial test', phone_number, ...over });
const newCall = (account: string) => planted('voice_calls', { account_id: account, channel: 'pstn', direction: 'outbound', purpose: 'service', status: 'dialing',
  livekit_call_id: `out_${randomUUID()}`, max_call_seconds: 300 });
const deleteCall = (account: string, id: string) => outcome(run('worker', account, 'DELETE FROM voice_calls WHERE id=$1', [id]));
/** No role can insert one, so the tests do it as the superuser. */
const wish = (account: string, over: Row = {}) => planted('voice_call_requests', { account_id: account, contact_id: account === B ? contactB : contactA,
  line_id: account === B ? lineB : lineA, purpose: 'service', ...over });
const set = (account: string, id: string, what: string, params: unknown[] = []) =>
  outcome(run('worker', account, `UPDATE voice_call_requests SET ${what} WHERE id=$1`, [id, ...params]));
/** As the job that starts a dial does it. */
const start = async (account: string, id: string, number = NUMBER, call?: string) =>
  set(account, id, "state='calling', code=NULL, call_id=$2, phone_number=$3", [call ?? await newCall(account), number]);
const END = "state='done', code='talked', phone_number=NULL, ended_at=now()", WAIT = "state='waiting', phone_number=NULL";
const request = (id: string) => one('SELECT contact_id, state, code, call_id, phone_number, ended_at FROM voice_call_requests WHERE id=$1', [id]);
const due = async (limit: number | null = 100) => (await run('worker', '', 'SELECT * FROM crm_due_voice_dials($1)', [limit])).rows as Row[];
const mine = (rows: Row[]) => rows.filter((r) => r.account_id === A || r.account_id === B).map((r) => r.request_id);

describe.skipIf(!connectionString)('Calls the AI is to make on PostgreSQL (ca3-c)', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 6 });
    if (!/test/i.test((await one('SELECT current_database() AS name')).name as string)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Dial test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Dial A',$2),($3,'Dial B',$4)", [A, ownerA, B, ownerB]);
    await all("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    contactA = await newContact(A);
    contactB = await newContact(B);
    lineA = await newLine(A, '918041000001');
    lineB = await newLine(B, '918041000002');
  });
  afterEach(async () => {
    for (const table of ['voice_call_requests', 'voice_calls']) await all(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
  });
  afterAll(async () => {
    try {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
    } finally {
      await pool?.end();
    }
  });

  const EVERYTHING = ['SELECT 1 FROM voice_call_requests', "UPDATE voice_call_requests SET code='x'", 'DELETE FROM voice_call_requests'];
  const plant = (role: Role, before = '') => outcome(run(role, A, ...insert('voice_call_requests', { contact_id: contactA, line_id: lineA, purpose: 'service' }), { before }));

  it('the app role and the others can do nothing at all with it', async () => {
    await wish(A);
    for (const role of ['app', 'platform', 'auth'] as const) {
      expect(await plant(role), role).toBe(DENIED);
      for (const sql of [...EVERYTHING, 'SELECT * FROM crm_due_voice_dials(1)']) expect(await outcome(run(role, A, sql)), `${role}: ${sql}`).toBe(DENIED);
    }
    // No column on its own either.
    expect(await all(`SELECT r, a.attname FROM unnest(ARRAY['bodhinox_app','bodhinox_platform','bodhinox_auth']) r, pg_attribute a
      WHERE a.attrelid='voice_call_requests'::regclass AND a.attnum > 0 AND has_column_privilege(r, a.attrelid, a.attnum, 'SELECT,INSERT,UPDATE,REFERENCES')`)).toEqual([]);
  });

  it('a grant on all tables, given by mistake, still opens nothing to the app role and lets nobody plant a call', async () => {
    const before = 'GRANT ALL ON ALL TABLES IN SCHEMA public TO bodhinox_app, bodhinox_worker';
    await wish(A);
    for (const sql of EVERYTHING) for (const member of ['owner', 'viewer']) expect(await outcome(run('app', A, sql, [], { member, before })), sql).toBe(0);
    for (const role of ['app', 'worker'] as const) expect(await plant(role, before), role).toBe(DENIED);
    // The grant was real: the worker, which has a policy, sees the row.
    expect(await outcome(run('worker', A, EVERYTHING[0], [], { before }))).toBe(1);
  });

  it('the worker cannot plant one, nor change who is called, from which line, why, over what or until when', async () => {
    const id = await wish(A);
    expect(await plant('worker')).toBe(DENIED);
    for (const what of [`contact_id='${contactA}'`, `line_id='${lineA}'`, "purpose='promotional'", "channel='whatsapp'", 'created_by=NULL', "expires_at=now() + interval '1 year'",
      'created_at=now()', 'id=gen_random_uuid()', `account_id='${A}'`]) expect(await set(A, id, what), what).toBe(DENIED);
    expect(await outcome(run('worker', A, 'TRUNCATE voice_call_requests'))).toBe(DENIED);
    expect(await set(A, id, "code='busy', attempts=1, start_failures=1, next_at=now(), updated_at=now()")).toBe(1);
    expect(await start(A, id)).toBe(1);
    expect(await set(A, id, END)).toBe(1);
    expect(await outcome(run('worker', A, 'DELETE FROM voice_call_requests WHERE id=$1', [id]))).toBe(1);
  });

  it('has one live call per number in a workspace, whatever the contact, channel or moment, and an unclear one keeps its place', async () => {
    const other = await newContact(A);
    const first = await wish(A), second = await wish(A, { contact_id: other }), whatsapp = await wish(A, { channel: 'whatsapp' });
    const both = await Promise.all([start(A, first), start(A, second)]);
    expect(both.map(String).sort()).toEqual(['1', UNIQUE]);
    const [live, loser] = both[0] === 1 ? [first, second] : [second, first];
    for (const state of ['calling', 'unclear']) {
      expect(await set(A, live, `state='${state}'`)).toBe(1);
      for (const id of [loser, whatsapp]) expect(await start(A, id), state).toBe(UNIQUE);
    }
    expect(await start(A, whatsapp, OTHER)).toBe(1);
    expect(await start(B, await wish(B))).toBe(1);
    expect(await set(A, live, END)).toBe(1);
    expect(await start(A, loser)).toBe(1);
    expect(await set(A, loser, WAIT)).toBe(1);
    expect(await start(A, await wish(A))).toBe(1);
    await all('DELETE FROM contacts WHERE id=$1', [other]);
  });

  it('takes the number in one spelling only, and holds it only while a call runs or is unclear', async () => {
    const id = await wish(A), call = await newCall(A);
    for (const wrong of ['', '09000012345', `+${NUMBER}`, `00${NUMBER}`, '9109000012345', '123456', '1234567890123456', `${NUMBER}\n`, null])
      expect(await set(A, id, "state='calling', call_id=$2, phone_number=$3", [call, wrong]), JSON.stringify(wrong)).toBe(CHECK);
    expect(await set(A, id, 'phone_number=$2', [NUMBER])).toBe(CHECK);
    expect(await start(A, id, NUMBER, call)).toBe(1);
    for (const what of ["state='waiting'", "state='done', ended_at=now()", "state='cancelled', ended_at=now()", 'phone_number=NULL', 'ended_at=now()', "state='unclear', phone_number=NULL"]) expect(await set(A, id, what), what).toBe(CHECK);
    expect(await set(A, id, END.replace(', ended_at=now()', ''))).toBe(CHECK);
    for (const what of ["state='open'", "code='Busy'", "code='a b'", "code=''", 'attempts=-1', 'attempts=21', 'start_failures=21']) expect(await set(A, id, what), what).toBe(CHECK);
    for (const over of [{ purpose: 'inbound' }, { channel: 'web_test' }, { state: 'done' }, { state: 'unclear' }]) await expect(wish(A, over), JSON.stringify(over)).rejects.toMatchObject({ code: CHECK });
  });

  it('an ended one never waits or calls again, and none starts to call without its call, for the owner of the table neither', async () => {
    const id = await wish(A), call = await newCall(A);
    const anyone = (what: string) => outcome(pool.query(`UPDATE voice_call_requests SET ${what} WHERE id=$1`, [id]));
    const calling = `state='calling', phone_number='${NUMBER}'`;
    expect(await set(A, id, calling)).toBe(REFUSED);
    expect(await anyone(calling)).toBe(REFUSED);
    for (const state of ['done', 'cancelled']) {
      await all('DELETE FROM voice_call_requests WHERE id=$1', [id]);
      await wish(A, { id });
      expect(await set(A, id, `state='${state}', ended_at=now()`)).toBe(1);
      for (const what of ["state='waiting', ended_at=NULL", `${calling}, call_id='${call}', ended_at=NULL`, `state='unclear', phone_number='${NUMBER}', ended_at=NULL`, `state='${state === 'done' ? 'cancelled' : 'done'}'`]) {
        expect(await set(A, id, what), what).toBe(REFUSED);
        expect(await anyone(what), what).toBe(REFUSED);
      }
    }
    // The time of a change is the database's.
    expect(await set(A, id, "updated_at='2020-01-01'")).toBe(1);
    expect(await one("SELECT updated_at > now() - interval '5 minutes' AS now FROM voice_call_requests WHERE id=$1", [id])).toEqual({ now: true });
  });

  it('each attempt needs a new call: neither a waiting nor an unclear one calls with the call it had, for the owner of the table neither', async () => {
    const id = await wish(A), first = await newCall(A);
    const again = `UPDATE voice_call_requests SET state='calling', phone_number='${NUMBER}'`;
    expect(await start(A, id, NUMBER, first)).toBe(1);
    for (const left of [WAIT, "state='unclear'"]) {
      expect(await set(A, id, left), left).toBe(1);
      const before = await request(id);
      expect(before.call_id, left).not.toBeNull();
      expect(await start(A, id, NUMBER, before.call_id as string), left).toBe(REFUSED);
      for (const sql of [again, `${again}, call_id=NULL`]) {
        expect(await outcome(run('worker', A, `${sql} WHERE id=$1`, [id])), `${left}: ${sql}`).toBe(REFUSED);
        await expect(all(`${sql} WHERE id=$1`, [id]), `${left}: ${sql}`).rejects.toMatchObject({ code: REFUSED, message: 'voice_call_request_no_call' });
      }
      expect(await request(id), left).toEqual(before);
      expect(await start(A, id), left).toBe(1);
      expect((await request(id)).call_id, left).not.toBe(before.call_id);
    }
    // While it calls, the same call stays.
    expect(await set(A, id, "state='calling', attempts=attempts + 1")).toBe(1);
  });

  it('tells the worker which ones are due, of every workspace, the oldest of each first, at most 100, and nothing but ids and times', async () => {
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    // Far in the past, so that rows of other test files do not come first.
    const old = at(-60 * 24 * 365 * 20), older = at(-60 * 24 * 365 * 21);
    const second = await wish(A, { next_at: old }), first = await wish(B, { next_at: older }), now = await wish(A), later = await wish(A, { next_at: at(5) });
    const calling = await wish(A, { next_at: older }), ended = await wish(A, { next_at: older }), unclear = await wish(A, { next_at: older });
    expect(await start(A, calling)).toBe(1);
    expect(await set(A, ended, "state='cancelled', ended_at=now()")).toBe(1);
    expect(await start(A, unclear, OTHER)).toBe(1);
    expect(await set(A, unclear, "state='unclear'")).toBe(1);
    // One past its last day is due too: the job ends it.
    const expired = await wish(A, { expires_at: at(-1) });
    const rows = await due();
    expect(mine(rows).slice(0, 2)).toEqual([first, second]);
    expect(mine(rows).sort()).toEqual([first, second, now, expired].sort());
    expect(mine(rows)).not.toContain(later);
    expect(rows[0]).toEqual({ account_id: B, request_id: first, next_at: older });
    expect(mine(await due(1))).toEqual([first]);
    for (const limit of [0, -5]) expect(await due(limit), String(limit)).toHaveLength(1);
    await all("INSERT INTO voice_call_requests(account_id,contact_id,line_id,purpose) SELECT $1,$2,$3,'service' FROM generate_series(1,120)", [A, contactA, lineA]);
    for (const limit of [100, 5000, null]) expect(await due(limit), String(limit)).toHaveLength(100);
    // One workspace with many, all older, does not hide the others: in turn, each with its oldest.
    await all('UPDATE voice_call_requests SET next_at=$2 WHERE account_id=$1', [A, older]);
    const last = await wish(B, { next_at: at(-2) });
    const [turn, places] = [await due(), (id: string) => mine(turn).indexOf(id)];
    expect(turn.slice(0, 4).map((r) => r.account_id).sort()).toEqual([A, A, B, B].sort());
    expect(places(first)).toBeLessThan(places(last));
  });

  it('another workspace sees and changes nothing, and a row cannot point to a contact, line or call that is not its own', async () => {
    const id = await wish(A), call = await newCall(A), waiting = await request(id);
    for (const account of [B, '']) {
      expect((await run('worker', account, 'SELECT * FROM voice_call_requests')).rows, account).toEqual([]);
      expect(await outcome(run('worker', account, "UPDATE voice_call_requests SET code='x'")), account).toBe(0);
      expect(await outcome(run('worker', account, 'DELETE FROM voice_call_requests')), account).toBe(0);
    }
    expect(await request(id)).toEqual(waiting);
    for (const over of [{ contact_id: contactA }, { line_id: lineA }, { call_id: call }]) await expect(wish(B, over), JSON.stringify(over)).rejects.toMatchObject({ code: FK });
    expect(await start(B, await wish(B), NUMBER, call)).toBe(FK);
  });

  it('a merge moves the requests in every state to the contact that stays', async () => {
    const keep = await newContact(A), merged = await newContact(A, NUMBER);
    const ids = [await wish(A, { contact_id: merged }), await wish(A, { contact_id: merged }), await wish(A, { contact_id: merged })], own = await wish(A, { contact_id: keep });
    expect(await start(A, ids[1])).toBe(1);
    expect(await set(A, ids[2], "state='cancelled', ended_at=now()")).toBe(1);
    const rows = () => all('SELECT * FROM voice_call_requests WHERE account_id=$1 ORDER BY id', [A]);
    const before = await rows(), merge = () => run('app', A, 'SELECT crm_merge_contacts($1,$2,true) AS r', [keep, merged]);
    // The merge refuses to run at all for an owner that row security binds (20270221600000).
    if ((await one("SELECT r.rolsuper OR r.rolbypassrls AS free FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.proname='crm_merge_contacts'")).free) {
      expect((await merge()).rows[0].r).not.toHaveProperty('error');
      expect(await rows()).toEqual(before.map((r) => ({ ...r, contact_id: keep, updated_at: ids.includes(r.id as string) ? expect.any(Date) : r.updated_at })));
    } else {
      expect(await outcome(merge())).toBe(DENIED);
      expect(await rows()).toEqual(before);
    }
    expect(await request(own)).toMatchObject({ contact_id: keep });
    await all('DELETE FROM contacts WHERE id=ANY($1::uuid[])', [[keep, merged]]);
  });

  it('a deleted contact or line takes its requests with it, in every state, and no others', async () => {
    const contact = await newContact(A, NUMBER), line = await newLine(A, '918041000003'), kept = await wish(A);
    for (const [over, sql, id] of [[{ contact_id: contact }, 'contacts', contact], [{ line_id: line }, 'voice_lines', line]] as const) {
      const [, calling, ended] = [await wish(A, over), await wish(A, over), await wish(A, over)];
      expect(await start(A, calling)).toBe(1);
      expect(await set(A, ended, "state='done', ended_at=now()")).toBe(1);
      // The app role deletes a contact as it always did, without any right on the requests.
      if (sql === 'contacts') expect(await outcome(run('app', A, 'DELETE FROM contacts WHERE id=$1', [id]))).toBe(1);
      else await all(`DELETE FROM ${sql} WHERE id=$1`, [id]);
      expect(await all('SELECT id FROM voice_call_requests WHERE account_id=$1', [A]), sql).toEqual([{ id: kept }]);
    }
  });

  it('a deleted call leaves its request: a waiting, unclear or ended one as it is, a calling one as unclear, its number still taken', async () => {
    const made = async (number: string, then?: string) => {
      const id = await wish(A), call = await newCall(A);
      expect(await start(A, id, number, call)).toBe(1);
      if (then) expect(await set(A, id, then), then).toBe(1);
      const before = await request(id);
      expect(await deleteCall(A, call), then).toBe(1);
      return { id, before, after: await request(id) };
    };
    for (const then of [`${WAIT}, code='busy'`, END, "state='unclear', code='no_word'"]) {
      const { id, before, after } = await made(OTHER, then);
      expect(before.call_id, then).not.toBeNull();
      expect(after, then).toEqual({ ...before, call_id: null });
      await all('DELETE FROM voice_call_requests WHERE id=$1', [id]);
    }
    const { id, after } = await made(NUMBER);
    expect(after).toEqual({ contact_id: contactA, state: 'unclear', code: 'call_gone', call_id: null, phone_number: NUMBER, ended_at: null });
    expect(await start(A, await wish(A))).toBe(UNIQUE);
    // It is not lost: the worker can still end it, or let it wait for a new call.
    expect(await set(A, id, WAIT)).toBe(1);
    expect(await start(A, id)).toBe(1);
    // Nor does the worker leave one behind by taking the call away itself.
    expect(await set(A, id, 'call_id=NULL')).toBe(1);
    expect(await request(id)).toMatchObject({ state: 'unclear', code: 'call_gone' });
    expect(await set(A, id, END)).toBe(1);
  });

  it('a purge takes the requests in every state with the workspace', async () => {
    const account = randomUUID();
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Dial C',$2)", [account, ownerA]);
    const over = { contact_id: await newContact(account, NUMBER), line_id: await newLine(account, '918041000004', { sip_outbound_trunk_id: `ST_${randomUUID()}` }) };
    const [, calling, unclear, ended] = [await wish(account, over), await wish(account, over), await wish(account, over), await wish(account, over)];
    expect(await start(account, calling)).toBe(1);
    expect(await start(account, unclear, OTHER)).toBe(1);
    expect(await set(account, unclear, "state='unclear'")).toBe(1);
    expect(await start(account, ended, '12025550123')).toBe(1);
    expect(await set(account, ended, END)).toBe(1);
    await all("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now()-interval '31 days',now()-interval '1 day')", [account]);
    expect((await run('worker', account, "SELECT crm_workspace_purge_finish($1,'{}'::jsonb,0) AS refused", [account])).rows).toEqual([{ refused: null }]);
    for (const table of ['accounts WHERE id', 'voice_call_requests WHERE account_id', 'voice_calls WHERE account_id', 'voice_lines WHERE account_id'])
      expect((await one(`SELECT count(*)::int AS n FROM ${table}=$1`, [account])).n, table).toBe(0);
    await all('DELETE FROM workspace_purges WHERE account_id=$1', [account]);
  });

  it('one outbound trunk serves one line of all workspaces while the line is there, and only the worker knows it', async () => {
    const trunk = `ST_${randomUUID()}`;
    const give = (account: string, line: string, value: string | null) => outcome(run('worker', account, 'UPDATE voice_lines SET sip_outbound_trunk_id=$2 WHERE id=$1', [line, value]));
    const second = await newLine(A, '918041000005');
    expect(await give(A, lineA, trunk)).toBe(1);
    expect(await give(A, second, trunk)).toBe(UNIQUE);
    expect(await give(B, lineB, trunk)).toBe(UNIQUE);
    expect(await give(B, lineA, null)).toBe(0);
    for (const wrong of ['', 'ST x', `${trunk}\n`, 'x'.repeat(129)]) expect(await give(B, lineB, wrong), JSON.stringify(wrong)).toBe(CHECK);
    for (const sql of ['SELECT sip_outbound_trunk_id FROM voice_lines', 'UPDATE voice_lines SET sip_outbound_trunk_id=NULL']) expect(await outcome(run('app', A, sql)), sql).toBe(DENIED);
    await all('UPDATE voice_lines SET deleted_at=now() WHERE id=$1', [lineA]);
    expect(await give(B, lineB, trunk)).toBe(1);
    await all('UPDATE voice_lines SET deleted_at=NULL, sip_outbound_trunk_id=NULL WHERE id=ANY($1::uuid[])', [[lineA, lineB]]);
    await all('DELETE FROM voice_lines WHERE id=$1', [second]);
  });

  it('a request that goes with its contact leaves the dialled number on the call, also when row security binds the owner of the tables', async () => {
    const contact = await newContact(A, '+919000054321'), id = await wish(A, { contact_id: contact });
    await start(A, id);
    const call = (await request(id))!.call_id, role = `dial_owner_${randomUUID().slice(0, 8)}`, db = await pool.connect();
    const kept = async () => { await db.query('DELETE FROM contacts WHERE id = $1', [contact]); return (await db.query('SELECT remote_phone FROM voice_calls WHERE id = $1', [call])).rows[0].remote_phone; };
    try {
      await db.query('BEGIN');
      await db.query(`CREATE ROLE ${role} NOLOGIN`);
      await db.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      for (const table of ['contacts', 'voice_calls', 'voice_call_requests']) await db.query(`ALTER TABLE ${table} OWNER TO ${role}`);
      for (const name of ['crm_voice_calls_keep_number', 'voice_call_requests_keep_number']) await db.query(`ALTER FUNCTION ${name}() OWNER TO ${role}`);
      await db.query('UPDATE voice_calls SET contact_id = $2 WHERE id = $1', [call, contact]);
      // The role is really bound: without the policies that the migrations give such an owner it sees nothing.
      await db.query(`SET LOCAL ROLE ${role}`);
      expect((await db.query('SELECT 1 FROM voice_calls WHERE id = $1', [call])).rows).toEqual([]);
      await db.query('RESET ROLE');
      await db.query(`CREATE POLICY dial_test_update ON voice_calls FOR UPDATE TO ${role} USING (true) WITH CHECK (true)`);
      await db.query(`CREATE POLICY dial_test_read ON voice_calls FOR SELECT TO ${role} USING (true)`);
      expect(await kept()).toBe(NUMBER);
    } finally { await db.query('ROLLBACK'); db.release(); }
    await all('DELETE FROM contacts WHERE id = $1', [contact]);
  });

  it('every key and check covers every row, the trigger is on, and the indexes are valid', async () => {
    expect(await all(`SELECT conname FROM pg_constraint WHERE NOT convalidated AND conrelid = ANY('{voice_call_requests,voice_lines}'::regclass[])`)).toEqual([]);
    expect(await all(`SELECT conname AS name, confrelid::regclass::text AS parent, confdeltype AS on_delete FROM pg_constraint WHERE contype='f' AND conrelid='voice_call_requests'::regclass ORDER BY 1`)).toEqual([
      { name: 'voice_call_requests_account_id_fkey', parent: 'accounts', on_delete: 'c' },
      { name: 'voice_call_requests_call_fkey', parent: 'voice_calls', on_delete: 'n' },
      { name: 'voice_call_requests_contact_fkey', parent: 'contacts', on_delete: 'c' },
      { name: 'voice_call_requests_line_fkey', parent: 'voice_lines', on_delete: 'c' },
    ]);
    expect(await all(`SELECT p.proname AS name, t.tgenabled AS on, p.prosecdef AS definer, p.proconfig AS config, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
      FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE NOT t.tgisinternal AND t.tgrelid='voice_call_requests'::regclass ORDER BY 1`)).toEqual(
      [{ name: 'voice_call_requests_guard', on: 'O', definer: false, config: ['search_path=public, pg_temp'], everyone: false },
        { name: 'voice_call_requests_keep_number', on: 'O', definer: true, config: ['search_path=public, pg_temp'], everyone: false }]);
    const indexes = ['voice_call_requests_call_idx', 'voice_call_requests_contact_idx', 'voice_call_requests_due_idx', 'voice_call_requests_live_number_key', 'voice_lines_live_outbound_trunk_key'];
    expect((await all('SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indisvalid AND c.relname=ANY($1) ORDER BY 1', [indexes])).map((r) => r.name)).toEqual(indexes);
  });
});
