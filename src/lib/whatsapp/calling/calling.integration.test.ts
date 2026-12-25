// v2.0-a WhatsApp calling on PostgreSQL: `calls` webhooks through processWebhook (switch on), replays and
// out-of-order deliveries, the enabled/connected/coexistence gate, tenancy and the SDP column grant, alert targets,
// no outbox event for call rows, and the widened notification checks.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { NOTIFICATION_EVENTS, NOTIFICATION_TYPE_BY_EVENT } from '@/lib/inbox/notify';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processWebhook } from '../process-webhook';
import { handleCallsChange } from './call-webhook';
import { callTargets } from './notify-call';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), scopedAgentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, scopedAgentA, viewerA, ownerB];
const seed = String(Date.now()).slice(-9);
const phone = { main: `71${seed}`, coex: `72${seed}`, off: `73${seed}`, gone: `74${seed}`, other: `75${seed}`, b: `76${seed}` };
const customer = `9196${seed.slice(-8)}`;
const cfg: Record<string, string> = {};
let owner: pg.Client;
const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n';
const T = Math.floor(Date.now() / 1000); // calls ring now; a connect older than 90 s is recorded as missed

type Body = Parameters<typeof processWebhook>[0];
const delivery = (phoneNumberId: string, value: Record<string, unknown>): Body => ({
  entry: [{ id: 'WABA', changes: [{ field: 'calls', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
}) as unknown as Body;
const connect = (id: string, phoneNumberId = phone.main, ts = T) => delivery(phoneNumberId, {
  contacts: [{ profile: { name: 'Caller' }, wa_id: customer }],
  calls: [{ id, from: customer, to: '1555', event: 'connect', timestamp: String(ts), direction: 'USER_INITIATED', session: { sdp_type: 'offer', sdp: SDP } }],
});
// Meta's terminate for a call nobody picked up has no start_time, end_time or duration; `picked` adds them.
const terminate = (id: string, ts = T + 40, extra: Record<string, unknown> = {}, phoneNumberId = phone.main) => delivery(phoneNumberId, {
  contacts: [{ profile: { name: 'Caller' }, wa_id: customer }],
  calls: [{ id, from: customer, to: '1555', event: 'terminate', timestamp: String(ts), direction: 'USER_INITIATED', status: 'Completed', ...extra }],
});
const picked = (ts = T + 40) => ({ start_time: String(T), end_time: String(ts), duration: ts - T });
const statuses = (items: { id: string; status: string }[], phoneNumberId = phone.main) => delivery(phoneNumberId, {
  statuses: items.map((s, i) => ({ ...s, type: 'call', timestamp: String(T + 5 + i), recipient_id: customer })),
});
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const callRow = (metaId: string) => one('SELECT * FROM whatsapp_calls WHERE account_id=$1 AND meta_call_id=$2', [A, metaId]);
const alertCounts = async (callId: string) => all(
  `SELECT user_id::text AS user_id, type, count(*)::int AS n FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2
   GROUP BY 1, 2 ORDER BY 2, 1`, [A, `call:${callId}:%`]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp calling on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Calling test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Calling A',$2),($3,'Calling B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'viewer'),($7,$8,'owner')`,
    [A, ownerA, adminA, agentA, scopedAgentA, viewerA, B, ownerB]);
    const addNumber = async (key: string, account: string, user: string, phoneNumberId: string, extra = '') => {
      cfg[key] = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at${extra ? `,${extra.split('=')[0]}` : ''})
        VALUES($1,$2,$3,$4,$5,$6,$7,now()${extra ? ',now()' : ''}) RETURNING id`,
      [account, user, phoneNumberId, `9${phoneNumberId}`, key === 'gone' ? '' : encrypt('test-only-token'), encrypt('test-only-verify'), key === 'gone' ? 'disconnected' : 'connected'])).id;
    };
    await addNumber('main', A, ownerA, phone.main);
    await addNumber('coex', A, ownerA, phone.coex, 'coexistence_onboarded_at=now()');
    await addNumber('off', A, ownerA, phone.off);
    await addNumber('gone', A, ownerA, phone.gone);
    await addNumber('other', A, ownerA, phone.other);
    await addNumber('b', B, ownerB, phone.b);
    for (const key of ['main', 'coex', 'gone']) {
      await owner.query("INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')", [A, cfg[key]]);
    }
    await owner.query("INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')", [B, cfg.b]);
    // The scoped agent may use only the "other" number.
    await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedAgentA]);
    await owner.query('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, scopedAgentA, cfg.other]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { process.env.WHATSAPP_CALLING_ENABLED = 'true'; });
  afterEach(() => { delete process.env.WHATSAPP_CALLING_ENABLED; });

  it('(a) connect then an unanswered terminate: one missed row, SDP gone, answered_by cleared, contact created', async () => {
    await processWebhook(connect('wacid.a'));
    const ringing = await callRow('wacid.a');
    expect(ringing).toMatchObject({ status: 'ringing', direction: 'inbound', sdp_offer: SDP, whatsapp_config_id: cfg.main });
    expect(ringing.contact_id).not.toBeNull();
    expect(ringing.conversation_id).toBeNull();
    await processWebhook(terminate('wacid.a'));
    const row = await callRow('wacid.a');
    expect(row).toMatchObject({
      status: 'missed', sdp_offer: null, sdp_answer: null, duration_seconds: null, meta_status: 'COMPLETED', ended_by: 'webhook', answered_by: null,
    });
    expect(row.ended_at.getTime()).toBe((T + 40) * 1000);
    expect((await all('SELECT id FROM whatsapp_calls WHERE account_id=$1 AND meta_call_id=$2', [A, 'wacid.a']))).toHaveLength(1);
  });

  it('(a2) v2.0-b: start_time and duration make a ringing row completed only when an accept was dispatched from the inbox', async () => {
    await processWebhook(connect('wacid.a2x'));
    await processWebhook(terminate('wacid.a2x', T + 40, picked()));
    const missed = await callRow('wacid.a2x');
    expect(missed).toMatchObject({ status: 'missed', accepted_at: null });
    expect((await alertCounts(missed.id)).some((c) => c.type === 'missed_call')).toBe(true);

    await processWebhook(connect('wacid.a2'));
    await owner.query("UPDATE whatsapp_calls SET sdp_answer='v=0 answer' WHERE account_id=$1 AND meta_call_id='wacid.a2'", [A]);
    await processWebhook(terminate('wacid.a2', T + 40, picked()));
    const row = await callRow('wacid.a2');
    expect(row).toMatchObject({ status: 'completed', duration_seconds: 40, sdp_offer: null, sdp_answer: null });
    expect(row.accepted_at.getTime()).toBe(T * 1000);
    expect((await alertCounts(row.id)).some((c) => c.type === 'missed_call')).toBe(false);
  });

  it('(b) a replayed delivery changes nothing and alerts once per target', async () => {
    for (let i = 0; i < 3; i++) await processWebhook(connect('wacid.b'));
    const first = await callRow('wacid.b');
    for (let i = 0; i < 3; i++) await processWebhook(terminate('wacid.b'));
    const settled = await callRow('wacid.b');
    for (let i = 0; i < 3; i++) { await processWebhook(connect('wacid.b')); await processWebhook(terminate('wacid.b')); }
    const after = await callRow('wacid.b');
    expect(after.updated_at).toEqual(settled.updated_at);
    expect(after.id).toBe(first.id);
    const counts = await alertCounts(first.id);
    const targets = [ownerA, adminA, agentA].sort();
    expect(counts).toEqual([
      ...targets.map((user_id) => ({ user_id, type: 'incoming_call', n: 1 })),
      ...targets.map((user_id) => ({ user_id, type: 'missed_call', n: 1 })),
    ]);
    const note = await one('SELECT title, body, link FROM notifications WHERE account_id=$1 AND dedupe_key=$2 LIMIT 1', [A, `call:${first.id}:missed`]);
    expect(note.body).toBe('Caller');
    expect(note.link).toBe('/contacts');
    expect(JSON.stringify(note)).not.toContain(customer);
  });

  it('(c) terminate before connect: one missed row, no SDP stored', async () => {
    await processWebhook(terminate('wacid.c'));
    await processWebhook(connect('wacid.c'));
    const row = await callRow('wacid.c');
    expect(row).toMatchObject({ status: 'missed', sdp_offer: null });
    const counts = await alertCounts(row.id);
    expect(counts.every((c) => c.type === 'missed_call' && c.n === 1)).toBe(true);
  });

  it('(d) stores nothing for a number without calling on, a disconnected number or a coexistence number', async () => {
    const resolver = async () => { throw new Error('must not resolve a contact'); };
    for (const phoneNumberId of [phone.off, phone.gone, phone.coex]) {
      const value = (connect('wacid.d', phoneNumberId) as unknown as { entry: { changes: { value: unknown }[] }[] }).entry[0].changes[0].value;
      expect(await handleCallsChange({ accountId: A, phoneNumberId, value }, resolver)).toEqual({ handled: false, event: 'CALL_NOT_ENABLED' });
    }
    expect(await all('SELECT id FROM whatsapp_calls WHERE meta_call_id=$1', ['wacid.d'])).toEqual([]);
    // And nothing at all while the switch is off.
    delete process.env.WHATSAPP_CALLING_ENABLED;
    await processWebhook(connect('wacid.d2'));
    expect(await all('SELECT id FROM whatsapp_calls WHERE meta_call_id=$1', ['wacid.d2'])).toEqual([]);
  });

  it('(e) keeps calls and settings inside their workspace', async () => {
    await processWebhook(connect('wacid.e'));
    const row = await callRow('wacid.e');
    const asB = { accountId: B, userId: ownerB, role: 'owner' as const };
    expect(await withTenant(asB, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM whatsapp_calls WHERE account_id=${A}::uuid`)).toEqual([]);
    expect(await withTenant(asB, (tx) => tx.$queryRaw<unknown[]>`SELECT whatsapp_config_id FROM whatsapp_call_settings WHERE account_id=${A}::uuid`)).toEqual([]);
    const asA = { accountId: A, userId: ownerA, role: 'owner' as const };
    expect((await withTenant(asA, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM whatsapp_calls WHERE id=${row.id}::uuid`))).toHaveLength(1);
    await expect(withTenant(asA, (tx) => tx.$executeRaw`UPDATE whatsapp_calls SET status='missed' WHERE id=${row.id}::uuid`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(asA, (tx) => tx.$executeRaw`INSERT INTO whatsapp_calls(whatsapp_config_id,meta_call_id,direction,status,started_at,last_event_at)
      VALUES(${cfg.main}::uuid,'wacid.forged','inbound','ringing',now(),now())`)).rejects.toThrow(/permission denied/);
    const touched = await withTenant({ accountId: B, role: 'owner' }, (tx) =>
      tx.$executeRaw`UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL WHERE id=${row.id}::uuid`, getWorkerPrisma());
    expect(touched).toBe(0);
    expect((await callRow('wacid.e')).status).toBe('ringing');
  });

  it('(f) the app role cannot read SDP', async () => {
    const asA = { accountId: A, userId: agentA, role: 'agent' as const };
    await expect(withTenant(asA, (tx) => tx.$queryRaw`SELECT sdp_offer FROM whatsapp_calls LIMIT 1`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(asA, (tx) => tx.$queryRaw`SELECT * FROM whatsapp_calls LIMIT 1`)).rejects.toThrow(/permission denied/);
    expect(Array.isArray(await withTenant(asA, (tx) => tx.$queryRaw`SELECT status FROM whatsapp_calls LIMIT 1`))).toBe(true);
  });

  it('(g) alerts the eligible assignee, otherwise agents and up with access to the number', async () => {
    const contact = (await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Target test') RETURNING id", [A, ownerA, `9195${seed.slice(-8)}`])).id;
    const conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [A, ownerA, contact, cfg.main, agentA])).id;
    const targets = (conversationId: string | null) => withTenant({ accountId: A, role: 'owner' },
      (tx) => callTargets(tx, { accountId: A, configId: cfg.main, conversationId }), getWorkerPrisma());
    expect(await targets(conversation)).toEqual([agentA]);
    expect((await targets(null)).sort()).toEqual([ownerA, adminA, agentA].sort());
    // calls.use restricted for agents: the assignee is no longer eligible and agents get nothing.
    await owner.query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','calls.use')", [A]);
    try {
      expect((await targets(conversation)).sort()).toEqual([ownerA, adminA].sort());
    } finally {
      await owner.query("DELETE FROM role_permission_restrictions WHERE account_id=$1 AND permission='calls.use'", [A]);
    }
    // The scoped agent is a target only on the number they may use; the viewer never is.
    const other = await withTenant({ accountId: A, role: 'owner' },
      (tx) => callTargets(tx, { accountId: A, configId: cfg.other, conversationId: null }), getWorkerPrisma());
    expect(other).toContain(scopedAgentA);
    expect(other).not.toContain(viewerA);
    expect(await targets(null)).not.toContain(scopedAgentA);
  });

  it('(h) feeds only the event feed (v2.0-g), emits no outbox event for call rows and never carries SDP', async () => {
    // v2.0-g records the call events; v2.0-h closes the call's bridge and writes no outbox event.
    // v2.1-j queues a CRM call-log job only for a workspace whose CRM logs calls; still no outbox event.
    expect(await all("SELECT tgname FROM pg_trigger WHERE tgrelid='whatsapp_calls'::regclass AND NOT tgisinternal ORDER BY tgname")).toEqual([{ tgname: 'whatsapp_calls_close_bridges' }, { tgname: 'whatsapp_calls_crm_call_log' }, { tgname: 'whatsapp_calls_domain_events' }]);
    expect(await all("SELECT tgname FROM pg_trigger WHERE tgrelid='whatsapp_call_bridges'::regclass AND NOT tgisinternal")).toEqual([]);
    expect(await all("SELECT id FROM domain_events WHERE account_id=$1 AND data::text ILIKE '%sdp%'", [A])).toEqual([]);
    expect(await all("SELECT id FROM outbox_events WHERE account_id=$1 AND (payload::text ILIKE '%sdp%' OR event_type ILIKE '%whatsapp_call%')", [A])).toEqual([]);
  });

  it('(i) the notification checks accept every event and type, old and new, and still refuse an unknown one', async () => {
    const defs = await all(`SELECT conname, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conname = ANY($1)`,
      [['notifications_type_check', 'notification_preferences_event_check', 'notification_email_queue_event_check', 'notification_push_queue_event_check']]);
    expect(defs).toHaveLength(4);
    const previousTypes = ['conversation_assigned', 'whatsapp_number_health', 'payment_received', 'low_stock', 'payment_exception', 'instagram_account_health'];
    for (const { conname, def, convalidated } of defs) {
      expect(convalidated).toBe(true);
      const values = conname === 'notifications_type_check' ? [...Object.values(NOTIFICATION_TYPE_BY_EVENT), ...previousTypes] : [...NOTIFICATION_EVENTS];
      for (const value of values) expect(def, `${conname} ${value}`).toContain(`'${value}'`);
    }
    await owner.query('BEGIN');
    try {
      await owner.query("INSERT INTO notification_preferences(account_id,user_id,event) VALUES($1,$2,'missed_call')", [A, agentA]);
      await expect(owner.query("INSERT INTO notification_preferences(account_id,user_id,event) VALUES($1,$2,'ringtone')", [A, adminA])).rejects.toMatchObject({ code: '23514' });
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it("(i2) keeps v1.1-d's 'handoff_unassigned' (20270205100000 runs before this migration) in all four checks", async () => {
    const defs = await all(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ANY($1)`,
      [['notifications_type_check', 'notification_preferences_event_check', 'notification_email_queue_event_check', 'notification_push_queue_event_check']]);
    expect(defs).toHaveLength(4);
    for (const { conname, def } of defs) expect(def, conname).toContain("'handoff_unassigned'");
    await owner.query('BEGIN');
    try {
      await owner.query("INSERT INTO notifications(account_id,user_id,type,title) VALUES($1,$2,'handoff_unassigned','Handed over')", [A, agentA]);
      await owner.query("INSERT INTO notification_preferences(account_id,user_id,event) VALUES($1,$2,'handoff_unassigned')", [A, agentA]);
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it('(k) a late or replayed connect is recorded as missed: no SDP, no incoming alert', async () => {
    await processWebhook(connect('wacid.k', phone.main, T - 600));
    const row = await callRow('wacid.k');
    expect(row).toMatchObject({ status: 'missed', ended_by: 'sweep', sdp_offer: null, sdp_answer: null });
    expect(row.ended_at.getTime()).toBe((T - 600 + 90) * 1000);
    const counts = await alertCounts(row.id);
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.every((c) => c.type === 'missed_call' && c.n === 1)).toBe(true);
  });

  it('(l) call statuses: accepted keeps SDP until terminate; failed ends it; an unknown id creates nothing', async () => {
    await processWebhook(connect('wacid.l'));
    await processWebhook(statuses([{ id: 'wacid.l', status: 'ACCEPTED' }]));
    const accepted = await callRow('wacid.l');
    expect(accepted).toMatchObject({ status: 'accepted', sdp_offer: SDP });
    expect(accepted.accepted_at).not.toBeNull();
    await processWebhook(terminate('wacid.l', T + 40, { status: 'Failed', ...picked() }));
    const ended = await callRow('wacid.l');
    expect(ended).toMatchObject({ status: 'failed', meta_status: 'FAILED', sdp_offer: null, sdp_answer: null, ended_by: 'webhook' });
    expect((await alertCounts(ended.id)).some((c) => c.type === 'missed_call')).toBe(false);
    // A REJECTED status for a call never seen creates no row.
    await processWebhook(statuses([{ id: 'wacid.l-unknown', status: 'REJECTED' }]));
    expect(await all('SELECT id FROM whatsapp_calls WHERE meta_call_id=$1', ['wacid.l-unknown'])).toEqual([]);
    // Rejected then terminate stays rejected.
    await processWebhook(connect('wacid.l2'));
    await processWebhook(statuses([{ id: 'wacid.l2', status: 'REJECTED' }]));
    await processWebhook(terminate('wacid.l2'));
    expect(await callRow('wacid.l2')).toMatchObject({ status: 'rejected', sdp_offer: null });
  });

  it('(m) after calling is turned off for a number, a stored call still ends and drops its SDP', async () => {
    await processWebhook(connect('wacid.m'));
    await processWebhook(statuses([{ id: 'wacid.m', status: 'ACCEPTED' }]));
    await owner.query('UPDATE whatsapp_call_settings SET calling_enabled=false WHERE account_id=$1 AND whatsapp_config_id=$2', [A, cfg.main]);
    try {
      const resolver = async () => { throw new Error('must not resolve a contact'); };
      const value = (terminate('wacid.m', T + 40, picked()) as unknown as { entry: { changes: { value: unknown }[] }[] }).entry[0].changes[0].value;
      expect(await handleCallsChange({ accountId: A, phoneNumberId: phone.main, value }, resolver)).toEqual({ handled: true, event: null });
      expect(await callRow('wacid.m')).toMatchObject({ status: 'completed', sdp_offer: null, sdp_answer: null });
      // A new call on the same number is still not stored.
      const fresh = (connect('wacid.m2') as unknown as { entry: { changes: { value: unknown }[] }[] }).entry[0].changes[0].value;
      expect(await handleCallsChange({ accountId: A, phoneNumberId: phone.main, value: fresh }, resolver)).toEqual({ handled: false, event: 'CALL_NOT_ENABLED' });
      expect(await all('SELECT id FROM whatsapp_calls WHERE meta_call_id=$1', ['wacid.m2'])).toEqual([]);
    } finally {
      await owner.query('UPDATE whatsapp_call_settings SET calling_enabled=true WHERE account_id=$1 AND whatsapp_config_id=$2', [A, cfg.main]);
    }
  });

  describe('(n) calls we placed (v2.0-c)', () => {
    const ours = (id: string, event: string, extra: Record<string, unknown> = {}, ts = T) => delivery(phone.main, {
      calls: [{ id, from: '1555', to: customer, event, timestamp: String(ts), direction: 'BUSINESS_INITIATED', ...extra }],
    });
    const answered = (opaque?: string) => ({ session: { sdp_type: 'answer', sdp: `${SDP}a=answer` }, biz_opaque_callback_data: opaque });
    const dialing = async (metaId?: string) => {
      const id = randomUUID();
      await owner.query(`INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,answered_by,started_at,last_event_at)
        VALUES($1::uuid,$2,$3,COALESCE($4,'pending/' || $1::uuid::text),'outbound','dialing',$5,now(),now())`, [id, A, cfg.main, metaId ?? null, agentA]);
      return id;
    };
    const byId = (id: string) => one('SELECT * FROM whatsapp_calls WHERE id=$1', [id]);
    beforeEach(() => { process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED = 'true'; });
    afterEach(() => { delete process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED; });

    it('a connect that beats our own answer attaches by our id; a replay changes nothing; accepted then ended is completed', async () => {
      const id = await dialing();
      await processWebhook(ours('wacid.n1', 'connect', answered(id)));
      const first = await byId(id);
      expect(first).toMatchObject({ status: 'dialing', meta_call_id: 'wacid.n1', sdp_answer: `${SDP}a=answer`, answered_by: agentA });
      await processWebhook(ours('wacid.n1', 'connect', { ...answered(id), session: { sdp_type: 'answer', sdp: 'v=0 other' } }));
      expect((await byId(id)).sdp_answer).toBe(`${SDP}a=answer`);
      await processWebhook(statuses([{ id: 'wacid.n1', status: 'ACCEPTED' }]));
      expect((await byId(id)).status).toBe('accepted');
      await processWebhook(ours('wacid.n1', 'terminate', { status: 'Completed', ...picked() }, T + 40));
      expect(await byId(id)).toMatchObject({ status: 'completed', duration_seconds: 40, sdp_answer: null, answered_by: agentA });
    });

    it('an unanswered one is failed without a missed-call alert', async () => {
      const id = await dialing('wacid.n2');
      await processWebhook(ours('wacid.n2', 'terminate', { status: 'Completed' }, T + 40));
      expect(await byId(id)).toMatchObject({ status: 'failed', ended_by: 'webhook', answered_by: agentA });
      expect(await alertCounts(id)).toEqual([]);
    });

    it('an unknown one creates no row, nor one of another workspace', async () => {
      const id = await dialing();
      const before = (await one('SELECT count(*)::int AS n FROM whatsapp_calls')).n;
      const resolver = async () => { throw new Error('must not resolve a contact'); };
      expect(await handleCallsChange({ accountId: A, phoneNumberId: phone.main, value: (ours('wacid.n3', 'connect', answered(randomUUID())) as unknown as
        { entry: { changes: { value: unknown }[] }[] }).entry[0].changes[0].value }, resolver)).toMatchObject({ handled: true });
      await processWebhook(delivery(phone.b, {
        calls: [{ id: 'wacid.n4', from: '1555', to: customer, event: 'connect', timestamp: String(T), direction: 'BUSINESS_INITIATED', ...answered(id) }],
      }));
      expect((await one('SELECT count(*)::int AS n FROM whatsapp_calls')).n).toBe(before);
      expect((await byId(id)).meta_call_id).toBe(`pending/${id}`);
    });

    it('with the outbound switch off the connect is not applied', async () => {
      delete process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED;
      const id = await dialing();
      await processWebhook(ours('wacid.n5', 'connect', answered(id)));
      expect(await byId(id)).toMatchObject({ status: 'dialing', sdp_answer: null, meta_call_id: `pending/${id}` });
    });
  });

  it('(j) a terminal row can never hold SDP', async () => {
    const row = await callRow('wacid.a');
    await expect(owner.query("UPDATE whatsapp_calls SET sdp_offer='v=0' WHERE id=$1", [row.id])).rejects.toMatchObject({ code: '23514' });
  });
});
