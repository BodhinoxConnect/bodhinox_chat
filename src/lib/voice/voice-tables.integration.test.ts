// ca1-a: the AI calling tables on a real PostgreSQL (prisma/migrations/20270401210000_voice_tables and its keys): workspace isolation as
// the app and worker roles, who may write what, the CHECKs, the inbound lookup and the sweep lister, once-only writes, and what is left
// after an agent, line, conversation, contact or WhatsApp call goes.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VOICE_DIAL_TIMEOUT_SECONDS, VOICE_END_GRACE_SECONDS, VOICE_RING_TIMEOUT_SECONDS } from './state';

const connectionString = process.env.TEST_DATABASE_URL;
const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
const TABLES = ['voice_settings', 'voice_lines', 'voice_agent_profiles', 'voice_calls', 'voice_call_turns', 'voice_call_events',
  'voice_call_metrics', 'voice_call_recordings'] as const;
type Role = 'app' | 'worker';
type Member = 'owner' | 'admin' | 'agent' | 'viewer';
type Row = Record<string, unknown>;

let pool: pg.Pool;
let serial = 0;
const next = () => ++serial;
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Row[];
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const idOf = async (sql: string, params: unknown[] = []) => (await one(sql, params)).id as string;

/** Runs as a constrained role inside one workspace, as withTenant does; row security applies. Commits unless it throws. */
async function as<T>(role: Role, account: string, work: (db: pg.PoolClient) => Promise<T>, member: Member = 'owner'): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL ROLE bodhinox_${role}`);
    await db.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.account_role',$3,true)",
      [account, account === A ? ownerA : ownerB, member]);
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
const DENIED = '42501', FK = '23503', UNIQUE = '23505', CHECK = '23514';

const agentIn = (account: string) => idOf('INSERT INTO ai_agents(account_id,name) VALUES($1,$2) RETURNING id', [account, `Voice ${next()}`]);
const contactIn = (account: string) => idOf('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
  [account, account === A ? ownerA : ownerB, `+9177${String(next()).padStart(3, '0')}${seed.slice(-5)}`, 'Caller']);
async function lineIn(account: string, over: { status?: string; trunk?: string | null; number?: string; agent?: string | null } = {}) {
  const n = next();
  const number = over.number ?? `9180${String(n).padStart(3, '0')}${seed.slice(-5)}`, trunk = over.trunk === undefined ? `ST_${seed}_${n}` : over.trunk;
  const id = await idOf('INSERT INTO voice_lines(account_id,label,phone_number,sip_trunk_id,status,agent_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
    [account, `Line ${n}`, number, trunk, over.status ?? 'active', over.agent ?? null]);
  return { id, number, trunk };
}
/** A call written by the owner; any column can be overridden. */
async function callIn(account: string, over: Row = {}) {
  const row: Row = { account_id: account, channel: 'pstn', direction: 'inbound', status: 'ringing', livekit_call_id: `SCL_${seed}_${next()}`, max_call_seconds: 300, ...over };
  const columns = Object.keys(row);
  return idOf(`INSERT INTO voice_calls(${columns.join(',')}) VALUES(${columns.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
}
const turn = 'INSERT INTO voice_call_turns(call_id,seq,speaker,content) VALUES($1,$2,\'caller\',$3)';
const event = "INSERT INTO voice_call_events(call_id,event_key,kind,source,applied,occurred_at) VALUES($1,$2,'answered','service',true,now())";
const recording = "INSERT INTO voice_call_recordings(call_id,mime_type,upload_expires_at) VALUES($1,'audio/ogg',now())";
const secondsAgo = (n: number) => new Date(Date.now() - n * 1000);

describe.skipIf(!connectionString)('AI calling tables on PostgreSQL (ca1-a)', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 4 });
    if (!/test/i.test((await one('SELECT current_database() AS name')).name as string)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Voice test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB]]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Voice A',$2),($3,'Voice B',$4)", [A, ownerA, B, ownerB]);
    await all("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
  });
  afterAll(async () => {
    try {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
    } finally {
      await pool?.end();
    }
  });

  describe('workspace isolation', () => {
    let agentA = '', lineA = '', callA = '';
    beforeAll(async () => {
      agentA = await agentIn(A);
      lineA = (await lineIn(A, { agent: agentA })).id;
      callA = await callIn(A, { line_id: lineA, agent_id: agentA });
      await all('INSERT INTO voice_settings(account_id) VALUES($1)', [A]);
      await all('INSERT INTO voice_agent_profiles(account_id,agent_id) VALUES($1,$2)', [A, agentA]);
      await run('worker', A, turn, [callA, 0, 'Hello']);
      await run('worker', A, event, [callA, 'answered']);
      await run('worker', A, 'INSERT INTO voice_call_metrics(call_id) VALUES($1)', [callA]);
      await run('worker', A, recording, [callA]);
    });

    it.each(TABLES.flatMap((table) => (['app', 'worker'] as const).map((role) => [table, role] as const)))(
      "%s: workspace B as %s reads, changes, deletes and plants nothing in workspace A's rows", async (table, role) => {
        const count = `SELECT count(*)::int AS n FROM ${table} WHERE account_id=$1`;
        expect((await run(role, A, count, [A])).rows[0].n, 'workspace A sees its own row').toBeGreaterThan(0);
        expect((await run(role, B, count, [A])).rows[0].n).toBe(0);
        const before = await all(`SELECT * FROM ${table} WHERE account_id=$1`, [A]);
        // A column the app role may update where it may update any.
        const column = table === 'voice_lines' ? 'label' : 'account_id';
        expect([0, DENIED]).toContain(await outcome(run(role, B, `UPDATE ${table} SET ${column}=${column} WHERE account_id=$1`, [A])));
        expect([0, DENIED]).toContain(await outcome(run(role, B, `DELETE FROM ${table} WHERE account_id=$1`, [A])));
        // A copy of A's own row, sent from B: refused by the policy or the missing grant, before any key is looked at.
        expect(await outcome(run(role, B, `INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(before[0])]))).toBe(DENIED);
        expect(await all(`SELECT * FROM ${table} WHERE account_id=$1`, [A])).toEqual(before);
      });

    it("refuses a child row that names another workspace's parent", async () => {
      const callB = await callIn(B);
      expect(await outcome(run('worker', B, turn, [callA, 5, 'x']))).toBe(FK);
      expect(await outcome(run('worker', B, event, [callA, 'x']))).toBe(FK);
      expect(await outcome(run('worker', B, 'INSERT INTO voice_call_metrics(call_id) VALUES($1)', [callA]))).toBe(FK);
      expect(await outcome(run('worker', B, recording, [callA]))).toBe(FK);
      for (const [column, value] of [['line_id', lineA], ['agent_id', agentA], ['contact_id', await contactIn(A)]])
        expect(await outcome(run('worker', B, `UPDATE voice_calls SET ${column}=$2 WHERE id=$1`, [callB, value])), column).toBe(FK);
      const lineB = await lineIn(B);
      expect(await outcome(run('app', B, 'UPDATE voice_lines SET agent_id=$2 WHERE id=$1', [lineB.id, agentA], 'admin'))).toBe(FK);
      expect(await outcome(run('app', B, 'INSERT INTO voice_agent_profiles(agent_id) VALUES($1)', [agentA], 'admin'))).toBe(FK);
    });
  });

  describe('who may write', () => {
    it('lets only admins write the settings, a voice profile and a line label', async () => {
      const agent = await agentIn(B), line = await lineIn(B);
      const settings = "INSERT INTO voice_settings(recording_mode) VALUES('off')", profile = 'INSERT INTO voice_agent_profiles(agent_id) VALUES($1)';
      const label = "UPDATE voice_lines SET label='Desk', agent_id=$2 WHERE id=$1";
      for (const member of ['viewer', 'agent'] as const) {
        expect(await outcome(run('app', B, settings, [], member)), member).toBe(DENIED);
        expect(await outcome(run('app', B, profile, [agent], member)), member).toBe(DENIED);
        expect(await outcome(run('app', B, label, [line.id, agent], member)), member).toBe(0);
      }
      expect(await outcome(run('app', B, settings, [], 'admin'))).toBe(1);
      expect(await outcome(run('app', B, profile, [agent], 'admin'))).toBe(1);
      expect(await outcome(run('app', B, label, [line.id, agent], 'admin'))).toBe(1);
      for (const member of ['viewer', 'agent'] as const) {
        expect(await outcome(run('app', B, "UPDATE voice_settings SET enabled=true", [], member)), member).toBe(0);
        expect(await outcome(run('app', B, 'UPDATE voice_agent_profiles SET enabled=true', [], member)), member).toBe(0);
        expect(await outcome(run('app', B, 'DELETE FROM voice_agent_profiles', [], member)), member).toBe(0);
      }
      // The worker reads what people set, and changes none of it.
      for (const table of ['voice_settings', 'voice_agent_profiles'])
        expect(await outcome(run('worker', B, `UPDATE ${table} SET enabled=true`)), table).toBe(DENIED);
      expect(await one('SELECT enabled FROM voice_settings WHERE account_id=$1', [B])).toEqual({ enabled: false });
    });

    it('an owner of a workspace can never set a number, trunk or status, add or remove a line, or read the trunk id', async () => {
      const line = await lineIn(A);
      for (const change of ["phone_number='919999900001'", "sip_trunk_id='ST_other'", "status='paused'", 'deleted_at=now()', "provider='plivo'"])
        expect(await outcome(run('app', A, `UPDATE voice_lines SET ${change} WHERE id=$1`, [line.id])), change).toBe(DENIED);
      expect(await outcome(run('app', A, "INSERT INTO voice_lines(label,phone_number) VALUES('Mine','919999900002')"))).toBe(DENIED);
      expect(await outcome(run('app', A, 'DELETE FROM voice_lines WHERE id=$1', [line.id]))).toBe(DENIED);
      expect(await outcome(run('app', A, 'SELECT sip_trunk_id FROM voice_lines'))).toBe(DENIED);
      expect((await run('app', A, 'SELECT phone_number, status FROM voice_lines WHERE id=$1', [line.id])).rows).toEqual([{ phone_number: line.number, status: 'active' }]);
      expect((await run('worker', A, 'SELECT sip_trunk_id FROM voice_lines WHERE id=$1', [line.id])).rows).toEqual([{ sip_trunk_id: line.trunk }]);
    });

    it('people never write a call or anything under it, and nobody rewrites a stored turn or event', async () => {
      const call = await callIn(A);
      await run('worker', A, turn, [call, 0, 'Hello']);
      await run('worker', A, event, [call, 'answered']);
      expect(await outcome(run('app', A, "UPDATE voice_calls SET language='hi-IN' WHERE id=$1", [call]))).toBe(DENIED);
      expect(await outcome(run('app', A, 'DELETE FROM voice_calls WHERE id=$1', [call]))).toBe(DENIED);
      expect(await outcome(run('app', A, turn, [call, 1, 'x']))).toBe(DENIED);
      expect(await outcome(run('worker', A, "UPDATE voice_call_turns SET content='x' WHERE call_id=$1", [call]))).toBe(DENIED);
      expect(await outcome(run('worker', A, 'UPDATE voice_call_events SET applied=false WHERE call_id=$1', [call]))).toBe(DENIED);
    });
  });

  describe('CHECKs', () => {
    it('refuses voice on with recording until an admin confirmed that callers are told', async () => {
      await all('INSERT INTO voice_settings(account_id) VALUES($1) ON CONFLICT DO NOTHING', [A]);
      const set = (sql: string) => outcome(run('app', A, `UPDATE voice_settings SET ${sql}`, [], 'admin'));
      expect(await set("enabled=true, recording_mode='on', consent_confirmed_at=NULL")).toBe(CHECK);
      expect(await set("enabled=true, recording_mode='off'")).toBe(1);
      expect(await set("recording_mode='on'")).toBe(CHECK);
      expect(await set("recording_mode='on', consent_confirmed_at=now()")).toBe(1);
      expect(await set('consent_confirmed_at=NULL')).toBe(CHECK);
      expect(await set('enabled=false, consent_confirmed_at=NULL')).toBe(1);
    });

    it('refuses a call with a contact and a number, and times that do not fit the status', async () => {
      const contact = await contactIn(A);
      const start = secondsAgo(60), later = secondsAgo(30), now = new Date();
      const bad: [string, Row][] = [
        ['contact and number', { contact_id: contact, remote_phone: '919800000001' }],
        ['live with an end', { ended_at: now }],
        ['final without an end', { status: 'missed' }],
        ['in progress without an answer', { status: 'in_progress' }],
        ['completed without an answer', { status: 'completed', started_at: start, ended_at: now }],
        ['missed with an answer', { status: 'missed', started_at: start, answered_at: later, ended_at: now }],
        ['answer before the start', { status: 'in_progress', started_at: later, answered_at: start }],
        ['end before the answer', { status: 'completed', started_at: start, answered_at: now, ended_at: later }],
        ['outbound with the inbound purpose', { direction: 'outbound', status: 'dialing' }],
        ['a WhatsApp call on another channel', { whatsapp_call_id: randomUUID() }],
      ];
      for (const [name, row] of bad) await expect(callIn(A, row), name).rejects.toMatchObject({ code: CHECK });
      await callIn(A, { contact_id: contact });
      await callIn(A, { remote_phone: '919800000001' });
      await callIn(A, { status: 'unknown', started_at: start, ended_at: now });
      await callIn(A, { status: 'failed', started_at: start, answered_at: later, ended_at: now });
      await callIn(A, { direction: 'outbound', purpose: 'service', status: 'dialing' });
    });

    it('refuses an active line without a trunk, and a ready recording without its size', async () => {
      await expect(lineIn(A, { trunk: null })).rejects.toMatchObject({ code: CHECK });
      const call = await callIn(A);
      await run('worker', A, recording, [call]);
      expect(await outcome(run('worker', A, "UPDATE voice_call_recordings SET status='ready', ready_at=now() WHERE call_id=$1", [call]))).toBe(CHECK);
      expect(await outcome(run('worker', A, "UPDATE voice_call_recordings SET status='ready', ready_at=now(), byte_size=10 WHERE call_id=$1", [call]))).toBe(1);
    });
  });

  describe('finding the workspace before it is known', () => {
    /** As the worker with no workspace set, as an inbound call is. */
    const lookup = async (number: string, trunk: string | null) =>
      (await run('worker', '', 'SELECT * FROM crm_voice_line_for_inbound($1,$2)', [number, trunk])).rows;

    it('needs the number and the trunk of the same live line, and returns a paused one with its status', async () => {
      const line = await lineIn(A), other = await lineIn(B);
      expect(await lookup(line.number, line.trunk)).toEqual([{ account_id: A, line_id: line.id, line_status: 'active' }]);
      expect(await lookup(line.number, other.trunk)).toEqual([]);
      expect(await lookup(other.number, line.trunk)).toEqual([]);
      expect(await lookup(line.number, null)).toEqual([]);
      await all("UPDATE voice_lines SET status='paused' WHERE id=$1", [line.id]);
      expect(await lookup(line.number, line.trunk)).toEqual([{ account_id: A, line_id: line.id, line_status: 'paused' }]);
      await all("UPDATE voice_lines SET status='pending' WHERE id=$1", [line.id]);
      expect(await lookup(line.number, line.trunk)).toEqual([]);
      await all("UPDATE voice_lines SET status='active', deleted_at=now() WHERE id=$1", [line.id]);
      expect(await lookup(line.number, line.trunk)).toEqual([]);
    });

    it('lets one live line own a number and a trunk across workspaces; a removed line frees both', async () => {
      const line = await lineIn(A);
      await expect(lineIn(B, { number: line.number })).rejects.toMatchObject({ code: UNIQUE });
      await expect(lineIn(B, { trunk: line.trunk })).rejects.toMatchObject({ code: UNIQUE });
      await all('UPDATE voice_lines SET deleted_at=now() WHERE id=$1', [line.id]);
      const taken = await lineIn(B, { number: line.number, trunk: line.trunk });
      expect(await lookup(line.number, line.trunk)).toEqual([{ account_id: B, line_id: taken.id, line_status: 'active' }]);
    });

    it('the sweep lister names a workspace with a stuck call and no other, at the timeouts of the state machine', async () => {
      const listed = async () => (await run('worker', '', 'SELECT account_id FROM crm_accounts_for_voice_sweep()')).rows.map((r) => r.account_id).filter((id) => id === A || id === B);
      const outbound = { direction: 'outbound', purpose: 'service', status: 'dialing' };
      const answered = (seconds: number) => ({ status: 'in_progress', started_at: secondsAgo(seconds + 5), answered_at: secondsAgo(seconds), max_call_seconds: 60 });
      const cases: [Row, Row][] = [
        [{ started_at: secondsAgo(VOICE_RING_TIMEOUT_SECONDS + 5) }, { started_at: secondsAgo(VOICE_RING_TIMEOUT_SECONDS - 20) }],
        [{ ...outbound, started_at: secondsAgo(VOICE_DIAL_TIMEOUT_SECONDS + 5) }, { ...outbound, started_at: secondsAgo(VOICE_DIAL_TIMEOUT_SECONDS - 20) }],
        [answered(60 + VOICE_END_GRACE_SECONDS + 5), answered(60 + VOICE_END_GRACE_SECONDS - 20)],
      ];
      for (const [stuck, running] of cases) {
        await all('DELETE FROM voice_calls WHERE account_id=ANY($1::uuid[])', [[A, B]]);
        await callIn(B, running);
        await callIn(B, { status: 'unknown', started_at: secondsAgo(9000), ended_at: new Date() });
        expect(await listed()).toEqual([]);
        await callIn(A, stuck);
        await callIn(A, stuck);
        expect(await listed()).toEqual([A]);
      }
    });

    it('only the worker may run either function', async () => {
      for (const role of ['app', 'auth', 'platform'])
        for (const fn of ['crm_voice_line_for_inbound(text,text)', 'crm_accounts_for_voice_sweep()'])
          expect(await one('SELECT has_function_privilege($1,$2,\'EXECUTE\') AS ok', [`bodhinox_${role}`, fn]), `${role} ${fn}`).toEqual({ ok: false });
    });
  });

  describe('once-only writes', () => {
    const insert = `INSERT INTO voice_calls(channel,direction,status,livekit_call_id,provider_call_id,max_call_seconds)
      VALUES('pstn','inbound','ringing',$1,$2,300) ON CONFLICT DO NOTHING RETURNING id`;

    it('two creations of one call at the same time leave one row', async () => {
      const key = `SCL_race_${seed}`;
      let second!: Promise<pg.QueryResult>;
      const first = await as('worker', A, async (db) => {
        const result = await db.query(insert, [key, null]);
        second = run('worker', A, insert, [key, null]);
        // The second insert waits on the first one's key until this transaction commits.
        const waiting = await Promise.race([second.then(() => 'finished'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))]);
        expect(waiting).toBe('waiting');
        return result;
      });
      expect(first.rowCount).toBe(1);
      expect((await second).rowCount).toBe(0);
      expect(await one('SELECT count(*)::int AS n FROM voice_calls WHERE livekit_call_id=$1', [key])).toEqual({ n: 1 });
    });

    it('a provider call id already in use does not stop a new call', async () => {
      const provider = `prov-${seed}`;
      expect((await run('worker', A, insert, [`SCL_p1_${seed}`, provider])).rowCount).toBe(1);
      expect((await run('worker', A, insert, [`SCL_p2_${seed}`, provider])).rowCount).toBe(0);
      expect((await run('worker', A, 'SELECT id FROM voice_calls WHERE livekit_call_id=$1', [`SCL_p2_${seed}`])).rowCount).toBe(0);
      expect((await run('worker', A, insert, [`SCL_p2_${seed}`, null])).rowCount).toBe(1);
      // The keys are per workspace: another workspace's ids never get in the way.
      expect((await run('worker', B, insert, [`SCL_p1_${seed}`, provider])).rowCount).toBe(1);
    });

    it('a repeated turn batch keeps the first words, and a repeated event stays one row', async () => {
      const call = await callIn(A);
      const batch = (words: string) => run('worker', A, `INSERT INTO voice_call_turns(call_id,seq,speaker,content)
        VALUES($1,0,'agent',$2),($1,1,'caller',$2) ON CONFLICT DO NOTHING`, [call, words]);
      expect((await batch('first')).rowCount).toBe(2);
      expect((await batch('second')).rowCount).toBe(0);
      expect(await all('SELECT seq, content FROM voice_call_turns WHERE call_id=$1 ORDER BY seq', [call])).toEqual([{ seq: 0, content: 'first' }, { seq: 1, content: 'first' }]);
      expect((await run('worker', A, `${event} ON CONFLICT DO NOTHING`, [call, 'answered'])).rowCount).toBe(1);
      expect((await run('worker', A, `${event} ON CONFLICT DO NOTHING`, [call, 'answered'])).rowCount).toBe(0);
    });
  });

  describe('what is left after a delete', () => {
    const pointers = (call: string) => one('SELECT line_id, agent_id, contact_id, conversation_id, whatsapp_call_id FROM voice_calls WHERE id=$1', [call]);

    it('an agent, a line, a conversation or a WhatsApp call goes: the call and its words stay', async () => {
      const agent = await agentIn(A), line = await lineIn(A, { agent }), contact = await contactIn(A);
      await all('INSERT INTO voice_agent_profiles(account_id,agent_id) VALUES($1,$2)', [A, agent]);
      const number = await idOf(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status)
        VALUES($1,$2,$3,$4,'test-only','connected') RETURNING id`, [A, ownerA, `77${seed}`, `87${seed}`]);
      const conversation = await idOf('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, contact, number]);
      const whatsapp = await idOf(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,started_at,last_event_at)
        VALUES($1,$2,$3,'inbound','ringing',now(),now()) RETURNING id`, [A, number, `wacid.voice.${seed}`]);
      const call = await callIn(A, { channel: 'whatsapp', line_id: line.id, agent_id: agent, contact_id: contact, conversation_id: conversation, whatsapp_call_id: whatsapp });
      await run('worker', A, turn, [call, 0, 'Hello']);
      const left: Row = { line_id: line.id, agent_id: agent, contact_id: contact, conversation_id: conversation, whatsapp_call_id: whatsapp };
      expect(await pointers(call)).toEqual(left);

      await all('DELETE FROM ai_agents WHERE id=$1', [agent]);
      expect(await pointers(call)).toEqual(Object.assign(left, { agent_id: null }));
      expect(await one('SELECT agent_id, status FROM voice_lines WHERE id=$1', [line.id])).toEqual({ agent_id: null, status: 'active' });
      expect(await all('SELECT 1 FROM voice_agent_profiles WHERE agent_id=$1', [agent])).toEqual([]);
      await run('worker', A, 'UPDATE voice_lines SET deleted_at=now() WHERE id=$1', [line.id]);
      expect(await pointers(call)).toEqual(left);
      await all('DELETE FROM voice_lines WHERE id=$1', [line.id]);
      expect(await pointers(call)).toEqual(Object.assign(left, { line_id: null }));
      await all('DELETE FROM conversations WHERE id=$1', [conversation]);
      expect(await pointers(call)).toEqual(Object.assign(left, { conversation_id: null }));
      await all('DELETE FROM whatsapp_calls WHERE id=$1', [whatsapp]);
      expect(await pointers(call)).toEqual(Object.assign(left, { whatsapp_call_id: null }));
      expect(await one('SELECT content FROM voice_call_turns WHERE call_id=$1', [call])).toEqual({ content: 'Hello' });
    });

    it('a member deletes a contact: its calls stay with every word, unlinked, and carry the number so an erasure still finds them', async () => {
      const numbered = (phone: string | null) => idOf('INSERT INTO contacts(account_id,user_id,phone,email,name) VALUES($1,$2,$3,$4,$5) RETURNING id', [A, ownerA, phone ?? '', phone ? null : `none-${seed}@example.invalid`, 'Caller']);
      const contact = await numbered(`+9197100${seed.slice(-5)}`), zeros = await numbered(`009196100${seed.slice(-5)}`), without = await numbered(null);
      const done: Row = { status: 'completed', answered_at: new Date(), started_at: new Date(), ended_at: new Date(), duration_seconds: 61 };
      const calls = [await callIn(A, { contact_id: contact, ...done }), await callIn(A, { contact_id: contact }), await callIn(A, { contact_id: zeros }), await callIn(A, { contact_id: without })];
      await run('worker', A, turn, [calls[0], 0, 'Hello']);
      const minutes = async () => Number((await one("SELECT crm_platform_usage_value($1,'voice_minutes_included') AS v", [A])).v);
      const used = await minutes();
      expect(used).toBeGreaterThan(0);
      expect((await run('app', A, 'DELETE FROM contacts WHERE id=ANY($1::uuid[])', [[contact, zeros, without]], 'agent')).rowCount).toBe(3);
      expect(await Promise.all(calls.map((id) => one('SELECT contact_id, remote_phone FROM voice_calls WHERE id=$1', [id])))).toEqual([
        { contact_id: null, remote_phone: `9197100${seed.slice(-5)}` }, { contact_id: null, remote_phone: `9197100${seed.slice(-5)}` },
        { contact_id: null, remote_phone: `9196100${seed.slice(-5)}` }, { contact_id: null, remote_phone: null }]);
      expect(await one('SELECT content FROM voice_call_turns WHERE call_id=$1', [calls[0]])).toEqual({ content: 'Hello' });
      expect(await minutes()).toBe(used);
    });

    it('a call goes: every word with it, and the recording row stays without a call so its audio can be removed', async () => {
      const call = await callIn(A), other = await callIn(A);
      for (const id of [call, other]) {
        await run('worker', A, turn, [id, 0, 'Hello']);
        await run('worker', A, event, [id, 'answered']);
        await run('worker', A, 'INSERT INTO voice_call_metrics(call_id) VALUES($1)', [id]);
      }
      const audio = (await run('worker', A, `${recording} RETURNING id`, [call])).rows[0].id;
      await run('worker', A, 'DELETE FROM voice_calls WHERE id=$1', [call]);
      expect(await pointers(call)).toBeUndefined();
      for (const table of ['voice_call_turns', 'voice_call_events', 'voice_call_metrics'])
        expect(await all(`SELECT call_id FROM ${table} WHERE call_id=ANY($1::uuid[])`, [[call, other]]), table).toEqual([{ call_id: other }]);
      expect(await one('SELECT account_id, call_id FROM voice_call_recordings WHERE id=$1', [audio])).toEqual({ account_id: A, call_id: null });
    });
  });

  it('counts the plan usage: live lines, and answered minutes of this month without browser tests, rounded up once', async () => {
    await all('DELETE FROM voice_calls WHERE account_id=$1', [B]);
    await all('DELETE FROM voice_lines WHERE account_id=$1', [B]);
    const usage = async (key: string) => Number((await one('SELECT crm_platform_usage_value($1,$2) AS v', [B, key])).v);
    expect([await usage('voice_lines'), await usage('voice_minutes_included')]).toEqual([0, 0]);
    await lineIn(B);
    await all('UPDATE voice_lines SET deleted_at=now() WHERE id=$1', [(await lineIn(B)).id]);
    const done = (seconds: number, over: Row = {}) => {
      const at = new Date();
      return callIn(B, { status: 'completed', started_at: at, answered_at: at, ended_at: at, duration_seconds: seconds, ...over });
    };
    await done(61);
    await done(61);
    await done(600, { channel: 'web_test' });
    const old = new Date(Date.now() - 40 * 86_400_000);
    await done(600, { started_at: old, answered_at: old, ended_at: old });
    expect([await usage('voice_lines'), await usage('voice_minutes_included')]).toEqual([1, 3]);
  });
});
