// v2.0-h sending a ringing call to a teammate on PostgreSQL: who may do it, who it can go to, who it then rings for, taking
// a call over, and the audit row.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { listActiveCalls, type Member } from './call-actions';
import { CallError } from './errors';
import { listCallTargets, redirectCall } from './redirect';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const [ownerA, adminA, agentA, ravi, scopedA, viewerA, ownerB] = Array.from({ length: 7 }, () => randomUUID());
const users = [ownerA, adminA, agentA, ravi, scopedA, viewerA, ownerB];
const seed = String(Date.now()).slice(-9);
const cfg: Record<string, string> = {};
let owner: pg.Client;

const m = (userId: string, role: Member['role'] = 'agent', accountId = A): Member => ({ accountId, userId, role });
const asOwner = m(ownerA, 'owner'), asAdmin = m(adminA, 'admin'), asAgent = m(agentA), asRavi = m(ravi), asB = m(ownerB, 'owner', B);

const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const row = (id: string) => one('SELECT * FROM whatsapp_calls WHERE id=$1', [id]);
const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error) => (error instanceof CallError ? error.code : String(error)));
const online = (userId: string) => owner.query(`INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',now())
  ON CONFLICT (account_id,user_id) DO UPDATE SET status='online', last_seen_at=now()`, [A, userId]);
const offline = (userId: string) => owner.query("UPDATE member_presence SET last_seen_at=now() - interval '5 minutes' WHERE account_id=$1 AND user_id=$2", [A, userId]);
const audits = (callId: string, action: string) => all('SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 AND action=$3 ORDER BY created_at, id', [A, callId, action]);

let calls = 0;
async function addCall(status: 'ringing' | 'accepted', answeredBy: string | null = null, account = A, conversation: string | null = null): Promise<string> {
  calls++;
  return (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,conversation_id,answered_by,started_at,accepted_at,last_event_at,sdp_offer)
    VALUES($1,$2,$3,'inbound',$4,$5,$6,now(),CASE WHEN $4='accepted' THEN now() END,now(),CASE WHEN $4='ringing' THEN 'v=0 offer' END) RETURNING id`,
  [account, account === A ? cfg.main : cfg.b, `wacid.v2h.send.${seed}.${calls}`, status, conversation, answeredBy])).id;
}
let conversation: string;
const lists = async (member: Member) => {
  const active = await listActiveCalls(member);
  if (!active.enabled) throw new Error('calling is off');
  return { rings: active.ringing.map((c) => c.id), watches: active.watching.map((c) => [c.id, c.ringing_for]) };
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Sending a ringing call to a teammate on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Member test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Redirect A',$2),($3,'Redirect B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'agent'),($1,$7,'viewer'),($8,$9,'owner')`,
    [A, ownerA, adminA, agentA, ravi, scopedA, viewerA, B, ownerB]);
    for (const [key, account, user] of [['main', A, ownerA], ['other', A, ownerA], ['b', B, ownerB]]) {
      const phone = `${key}R${seed}`;
      cfg[key] = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
        VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`, [account, user, phone, `9${phone}`, encrypt('test-only-token'), encrypt('test-only-verify')])).id;
      await owner.query("INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')", [account, cfg[key]]);
    }
    // scopedA may only use the other number.
    await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
    await owner.query('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, scopedA, cfg.other]);
    const contact = (await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha Caller') RETURNING id", [A, ownerA, `+9198${seed.slice(-8)}`])).id;
    conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [A, ownerA, contact, cfg.main, agentA])).id;
    await owner.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1::uuid,'Ravi',$1::uuid::text || '@example.invalid',$2,'agent') ON CONFLICT (user_id) DO UPDATE SET full_name=EXCLUDED.full_name", [ravi, A]);
    await owner.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1::uuid,'Asha Agent',$1::uuid::text || '@example.invalid',$2,'agent') ON CONFLICT (user_id) DO UPDATE SET full_name=EXCLUDED.full_name", [agentA, A]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    process.env.WHATSAPP_CALLING_ENABLED = 'true';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await owner.query("UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, sdp_answer=NULL, ended_at=now() WHERE account_id=ANY($1::uuid[]) AND status IN ('ringing','accepted')", [[A, B]]);
    await owner.query("DELETE FROM role_permission_restrictions WHERE account_id=$1 AND permission='calls.use'", [A]);
    for (const id of users.slice(0, 6)) await online(id);
  });
  afterEach(() => { delete process.env.WHATSAPP_CALLING_ENABLED; vi.restoreAllMocks(); });

  it('rings only for the teammate it was sent to; others stop ringing and admins can watch it', async () => {
    const id = await addCall('ringing');
    expect((await lists(asRavi)).rings).toEqual([id]);
    await redirectCall(asAgent, id, { userIds: [ravi, ravi.toUpperCase()] });
    expect((await row(id)).ring_user_ids).toEqual([ravi]);
    expect(await lists(asRavi)).toEqual({ rings: [id], watches: [] });
    expect(await lists(asAgent)).toEqual({ rings: [], watches: [] });
    expect(await lists(asAdmin)).toEqual({ rings: [], watches: [[id, 'Ravi']] });
    expect(await audits(id, 'whatsapp.call_redirected')).toEqual([{ user_id: agentA, metadata: { to: [ravi], take: false } }]);
    // The teammate goes offline: the normal rule applies again (nobody is assigned, so everyone).
    await offline(ravi);
    expect((await lists(asAgent)).rings).toEqual([id]);
    expect(await lists(asAdmin)).toEqual({ rings: [id], watches: [] });
  });

  it('a teammate whose tab is gone loses the call after 15 seconds without an acknowledgement (fix-j)', async () => {
    const id = await addCall('ringing');
    await owner.query("UPDATE member_presence SET last_seen_at=now() - interval '40 seconds' WHERE account_id=$1 AND user_id=$2", [A, ravi]);
    await redirectCall(asAgent, id, { userIds: [ravi] });
    expect(await lists(asAgent)).toEqual({ rings: [], watches: [] });
    await owner.query("UPDATE whatsapp_calls SET updated_at=now() - interval '20 seconds' WHERE id=$1", [id]);
    expect(await lists(asAgent)).toEqual({ rings: [id], watches: [] });
    expect(await lists(asAdmin)).toEqual({ rings: [id], watches: [] });
    // Their browser is there after all: its poll acknowledges, and only they ring again.
    expect((await lists(asRavi)).rings).toEqual([id]);
    expect(await lists(asAgent)).toEqual({ rings: [], watches: [] });
    expect(await lists(asAdmin)).toEqual({ rings: [], watches: [[id, 'Ravi']] });
  });

  it('an assigned call rings for the assignee; only they and admins may send it; admins may take it', async () => {
    const id = await addCall('ringing', null, A, conversation);
    expect(await lists(asOwner)).toEqual({ rings: [], watches: [[id, 'Asha Agent']] });
    expect(await codeOf(redirectCall(asRavi, id, { userIds: [ownerA] }))).toBe('not_found');
    expect(await codeOf(redirectCall(asRavi, id, { take: true }))).toBe('not_found');
    expect(await codeOf(redirectCall(asAgent, id, { take: true }))).toBe('not_found');
    expect((await row(id)).ring_user_ids).toBeNull();
    expect(await audits(id, 'whatsapp.call_redirected')).toEqual([]);
    await redirectCall(asAdmin, id, { userIds: [ravi] });
    expect((await lists(asRavi)).rings).toEqual([id]);
    await offline(ownerA);
    await redirectCall(asOwner, id, { take: true });
    expect((await row(id)).ring_user_ids).toEqual([ownerA]);
    expect((await audits(id, 'whatsapp.call_redirected')).at(-1)).toEqual({ user_id: ownerA, metadata: { to: [ownerA], take: true } });
  });

  describe("a chat nobody has rings the contact's owner first (A03 233)", () => {
    let contact = '', free = '';
    const setting = (on: boolean) => owner.query(`INSERT INTO workspace_inbox_settings(account_id,route_to_contact_owner,auto_assign_mode) VALUES($1,$2,'off')
      ON CONFLICT (account_id) DO UPDATE SET route_to_contact_owner=EXCLUDED.route_to_contact_owner`, [A, on]);
    const ownedBy = (userId: string | null) => owner.query('UPDATE contacts SET owner_id=$2 WHERE id=$1', [contact, userId]);
    const ring = async (chat: string | null = free) => {
      const id = await addCall('ringing', null, A, chat);
      await owner.query('UPDATE whatsapp_calls SET contact_id=$2 WHERE id=$1', [id, contact]);
      return id;
    };
    /** Who hears it: the owner alone, or everyone as before. */
    const alone = async (id: string) => {
      expect(await lists(asRavi)).toEqual({ rings: [id], watches: [] });
      expect(await lists(asAgent)).toEqual({ rings: [], watches: [] });
      expect(await lists(asAdmin)).toEqual({ rings: [], watches: [[id, 'Ravi']] });
    };
    const everyone = async (id: string) => { for (const who of [asAgent, asAdmin]) expect(await lists(who)).toEqual({ rings: [id], watches: [] }); };
    const next = async () => { await owner.query("UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, ended_at=now() WHERE account_id=$1 AND status='ringing'", [A]); return ring(); };

    beforeEach(async () => {
      process.env.INBOX_TEAM_TOOLS_ENABLED = 'true';
      contact ||= (await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Owned Caller') RETURNING id", [A, ownerA, `+9197${seed.slice(-8)}`])).id;
      free ||= (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, contact, cfg.main])).id;
      await setting(true);
      await ownedBy(ravi);
    });
    afterEach(async () => { delete process.env.INBOX_TEAM_TOOLS_ENABLED; await setting(false); });

    it('rings the owner alone, who may send it on; the call assigns nothing', async () => {
      const id = await ring();
      await alone(id);
      expect(await codeOf(redirectCall(asAgent, id, { userIds: [ownerA] }))).toBe('not_found');
      await redirectCall(asRavi, id, { userIds: [agentA] });
      expect((await lists(asAgent)).rings).toEqual([id]);
      expect((await one('SELECT assigned_agent_id FROM conversations WHERE id=$1', [free])).assigned_agent_id).toBeNull();
      await owner.query("UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, ended_at=now() WHERE id=$1", [id]);
      // A caller without a chat has an owner too.
      await alone(await ring(null));
    });

    it('rings as before when the owner is offline, may not take the call, does not acknowledge it or is not in the workspace', async () => {
      await offline(ravi);
      await everyone(await ring());
      await online(ravi);
      for (const other of [scopedA, viewerA, ownerB, null]) { await ownedBy(other); await everyone(await next()); }
      await ownedBy(ravi);
      const id = await next();
      await owner.query("UPDATE member_presence SET last_seen_at=now() - interval '40 seconds' WHERE account_id=$1 AND user_id=$2", [A, ravi]);
      await owner.query("UPDATE whatsapp_calls SET started_at=now() - interval '20 seconds' WHERE id=$1", [id]);
      await everyone(id);
    });

    it('never goes before an assignee, ready or not; the setting or the switch off changes nothing', async () => {
      const id = await ring(conversation);
      expect(await lists(asOwner)).toEqual({ rings: [], watches: [[id, 'Asha Agent']] });
      expect((await lists(asRavi)).rings).toEqual([]);
      await offline(agentA);
      expect((await lists(asOwner)).rings).toEqual([id]);
      await online(agentA);
      await setting(false);
      await everyone(await next());
      await setting(true);
      delete process.env.INBOX_TEAM_TOOLS_ENABLED;
      await everyone(await next());
    });
  });

  it('refuses a target who cannot take the call, leaving it as it was', async () => {
    const id = await addCall('ringing');
    const to = (userId: string) => codeOf(redirectCall(asOwner, id, { userIds: [ravi, userId] }));
    expect(await to(scopedA)).toBe('target_unavailable');
    expect(await to(viewerA)).toBe('target_unavailable');
    expect(await to(ownerB)).toBe('target_unavailable');
    expect(await to(randomUUID())).toBe('target_unavailable');
    await offline(agentA);
    expect(await to(agentA)).toBe('target_unavailable');
    await online(agentA);
    await owner.query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','calls.use')", [A]);
    expect(await to(agentA)).toBe('target_unavailable');
    expect(await codeOf(redirectCall(asOwner, id, { userIds: [] }))).toBe('invalid');
    expect(await codeOf(redirectCall(asOwner, id, { userIds: Array.from({ length: 6 }, () => randomUUID()) }))).toBe('invalid');
    expect((await row(id)).ring_user_ids).toBeNull();
  });

  it('is refused once someone is answering or the call is over; our own or a stale claim is given up', async () => {
    const id = await addCall('ringing', ravi);
    expect(await codeOf(redirectCall(asAdmin, id, { userIds: [agentA] }))).toBe('claimed');
    await owner.query("UPDATE whatsapp_calls SET updated_at=now() - interval '20 seconds' WHERE id=$1", [id]);
    await redirectCall(asAdmin, id, { userIds: [agentA] });
    expect((await row(id)).answered_by).toBeNull();
    await owner.query('UPDATE whatsapp_calls SET answered_by=$2, updated_at=now() WHERE id=$1', [id, agentA]);
    await redirectCall(asAgent, id, { userIds: [ravi] });
    expect((await row(id)).answered_by).toBeNull();
    // An answer is on its way to Meta.
    await owner.query("UPDATE whatsapp_calls SET answered_by=$2, sdp_answer='v=0', updated_at=now() - interval '20 seconds' WHERE id=$1", [id, ravi]);
    expect(await codeOf(redirectCall(asAdmin, id, { take: true }))).toBe('claimed');
    await owner.query("UPDATE whatsapp_calls SET status='missed', answered_by=NULL, sdp_answer=NULL, sdp_offer=NULL, ended_at=now() WHERE id=$1", [id]);
    expect(await codeOf(redirectCall(asAdmin, id, { take: true }))).toBe('ended');
  });

  it('another workspace cannot see or send the call', async () => {
    const id = await addCall('ringing');
    expect(await codeOf(redirectCall(asB, id, { take: true }))).toBe('not_found');
    expect(await codeOf(listCallTargets(asB, id))).toBe('not_found');
    expect((await row(id)).ring_user_ids).toBeNull();
  });

  it('lists the teammates who may take it, online first, without ourselves', async () => {
    const id = await addCall('ringing');
    await offline(agentA);
    const targets = await listCallTargets(asAdmin, id);
    expect(targets.map((t) => t.user_id).sort()).toEqual([ownerA, agentA, ravi].sort());
    expect(targets.at(-1)).toEqual({ user_id: agentA, name: 'Asha Agent', online: false });
    expect(targets.slice(0, 2).every((t) => t.online)).toBe(true);
    await owner.query("UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, ended_at=now() WHERE id=$1", [id]);
    expect(await codeOf(listCallTargets(asAdmin, id))).toBe('not_found');
  });
});
