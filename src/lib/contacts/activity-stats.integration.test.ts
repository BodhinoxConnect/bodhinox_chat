// Activity details of a contact (A07, 170) on PostgreSQL: a member gets counts of only the chats this member may see, the
// 30 and 90 day limits, what counts as sent, both kinds of hand-over, and a failure that never reaches the page.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { contactActivityStats } from './activity-stats';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), mateA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
let db: pg.Client;
let numberA: string, flow: string;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const as = (userId: string, role: 'owner' | 'admin' | 'agent' | 'viewer', accountId = A) => ({ accountId, userId, role });
const owner = as(ownerA, 'owner'), agent = as(agentA, 'agent'), mate = as(mateA, 'agent'), viewer = as(viewerA, 'viewer');

let people = 0;
const contact = async () => (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
  [A, ownerA, `+1518${seed}${++people}`, 'Activity'])).rows[0].id as string;
/** A chat of the contact: the first on the workspace's number, others on Instagram accounts of their own. */
async function chat(contactId: string, assigned: string | null = null, instagram = false) {
  let account: string | null = null;
  if (instagram)
    account = (await q("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc) VALUES($1,$2,'shop','test-only') RETURNING id",
      [A, `17${seed}${++people}`])).rows[0].id as string;
  return (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,assigned_agent_id)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [A, ownerA, contactId, instagram ? 'instagram' : 'whatsapp', instagram ? null : numberA, account, assigned])).rows[0].id as string;
}
async function message(chatId: string, ago: string, over: { from?: string; type?: string; status?: string; hidden?: boolean; deleted?: boolean } = {}) {
  await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at,hidden_at,hidden_by,deleted_by_customer_at)
    VALUES($1,$2,$3,$4,'test',$5,now()-$6::interval,CASE WHEN $7 THEN now() END,CASE WHEN $7 THEN $9::uuid END,CASE WHEN $8 THEN now() END)`,
    [A, chatId, over.from ?? 'customer', over.type ?? 'text', over.status ?? 'delivered', ago, !!over.hidden, !!over.deleted, ownerA]);
}
const aiHandOver = (chatId: string, ago: string, outcome = 'handed_off') => q(
  "INSERT INTO ai_reply_events(account_id,conversation_id,outcome,reason,customer_text,created_at) VALUES($1,$2,$3,'model_handoff','SECRET words',now()-$4::interval)",
  [A, chatId, outcome, ago]);
const flowRun = (contactId: string, chatId: string, ago: string, status = 'handed_off') => q(
  `INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,started_at,ended_at)
   VALUES($1,$2,$3,$4,$5,$6,now()-$7::interval,now()-$7::interval)`, [A, flow, ownerA, contactId, chatId, status, ago]);
const visibility = (value: string) => q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [A, value]);
const NOTHING = { status: 'none', last_wrote_at: null, active_days: 30, days: 90, templates_sent: 0, messages_sent: 0, messages_received: 0, handed_over: 0 };

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('contact activity details', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, mateA, viewerA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Activity','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Activity A',$2),($3,'Activity B',$4)", [A, ownerA, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`,
      [A, ownerA, agentA, mateA, viewerA, B, ownerB]);
    numberA = (await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token) VALUES($1,$2,$3,'test-only') RETURNING id",
      [A, ownerA, `pn-${seed}`])).rows[0].id;
    flow = (await q("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Activity','manual') RETURNING id", [A, ownerA])).rows[0].id;
  }, 120_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await visibility('all');
  });
  afterAll(async () => {
    await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, mateA, viewerA, ownerB]]);
    await db.end();
    await disconnectDatabases();
  }, 120_000);

  it('answers zeros for a contact without a chat', async () => {
    expect(await contactActivityStats(owner, await contact())).toEqual(NOTHING);
  });

  it('counts only the chats this member may see, for messages, hand-overs and the status', async () => {
    const person = await contact();
    const mine = await chat(person, agentA), theirs = await chat(person, mateA, true);
    await message(mine, '40 days');
    await message(mine, '1 day', { from: 'agent' });
    await aiHandOver(mine, '1 day');
    for (let i = 0; i < 3; i++) await message(theirs, '2 days');
    await message(theirs, '1 day', { from: 'bot', type: 'template' });
    await aiHandOver(theirs, '1 day');
    await flowRun(person, theirs, '1 day');

    const all = { status: 'active', templates_sent: 1, messages_sent: 1, messages_received: 4, handed_over: 3 };
    for (const member of [owner, agent, mate, viewer]) expect(await contactActivityStats(member, person)).toMatchObject(all);

    await visibility('assigned_or_team');
    expect(await contactActivityStats(owner, person)).toMatchObject(all);
    expect(await contactActivityStats(agent, person)).toMatchObject({ status: 'inactive', templates_sent: 0, messages_sent: 1, messages_received: 1, handed_over: 1 });
    expect(await contactActivityStats(mate, person)).toMatchObject({ status: 'active', templates_sent: 1, messages_sent: 0, messages_received: 3, handed_over: 2 });
    // Neither chat is the viewer's: exactly the answer of a contact without a chat.
    expect(await contactActivityStats(viewer, person)).toEqual(NOTHING);
  });

  it("follows the member's channels", async () => {
    const person = await contact();
    const whatsapp = await chat(person), instagram = await chat(person, null, true);
    await message(whatsapp, '1 day');
    await message(instagram, '1 day');
    await message(instagram, '1 day');
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, agentA]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, agentA, numberA]);
    try {
      expect((await contactActivityStats(agent, person))?.messages_received).toBe(1);
      expect((await contactActivityStats(mate, person))?.messages_received).toBe(3);
    } finally {
      await q('DELETE FROM member_channel_grants WHERE account_id=$1', [A]);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [A]);
    }
  });

  it.each([['29 days', 'active'], ['29 days 23 hours 59 minutes', 'active'], ['30 days 1 minute', 'inactive'], ['31 days', 'inactive'], ['200 days', 'inactive']])(
    'a customer who last wrote %s ago is %s', async (ago, status) => {
      const person = await contact();
      const id = await chat(person);
      await message(id, ago);
      await message(id, '1 hour', { from: 'agent' });
      const stats = await contactActivityStats(agent, person);
      expect(stats).toMatchObject({ status, messages_sent: 1, messages_received: ago === '200 days' ? 0 : 1 });
      expect(stats?.last_wrote_at).toMatch(/^\d{4}-/);
    });

  it('counts the last 90 days, templates apart, and nothing that was not sent', async () => {
    const person = await contact();
    const id = await chat(person);
    for (const ago of ['89 days 23 hours', '90 days 1 minute']) {
      await message(id, ago);
      await message(id, ago, { from: 'agent' });
      await message(id, ago, { from: 'agent', type: 'template' });
      await aiHandOver(id, ago);
      await flowRun(person, id, ago);
    }
    await message(id, '1 day', { from: 'agent', type: 'template', status: 'failed' });
    await message(id, '1 day', { from: 'bot', status: 'failed' });
    await message(id, '1 day', { from: 'bot', status: 'sending' });
    await message(id, '1 day', { from: 'bot', type: 'image', status: 'read' });
    await aiHandOver(id, '1 day', 'replied');
    await flowRun(person, id, '1 day', 'completed');
    expect(await contactActivityStats(agent, person)).toMatchObject({ templates_sent: 1, messages_sent: 2, messages_received: 1, handed_over: 2 });
  });

  it('leaves out messages hidden from the team for agents, as the chat does; one the customer deleted still counts', async () => {
    const person = await contact();
    const id = await chat(person);
    await message(id, '1 day', { hidden: true });
    await message(id, '40 days', { deleted: true });
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    expect(await contactActivityStats(agent, person)).toMatchObject({ status: 'inactive', messages_received: 1 });
    expect(await contactActivityStats(owner, person)).toMatchObject({ status: 'active', messages_received: 2 });
    vi.stubEnv('HIDE_MESSAGE_ENABLED', '');
    expect(await contactActivityStats(agent, person)).toMatchObject({ status: 'active', messages_received: 2 });
  });

  it('gives an agent the number of AI hand-overs, while the record itself stays closed to agents', async () => {
    const person = await contact();
    const id = await chat(person);
    await aiHandOver(id, '1 day');
    const stats = await contactActivityStats(agent, person);
    expect(stats?.handed_over).toBe(1);
    expect(JSON.stringify(stats)).not.toContain('SECRET');
    expect(await withTenant(agent, (tx) => tx.$queryRaw`SELECT 1 FROM ai_reply_events`)).toEqual([]);
  });

  it("answers zeros for another workspace's contact, and nothing without a member", async () => {
    const person = await contact();
    await message(await chat(person), '1 day');
    expect(await contactActivityStats(as(ownerB, 'owner', B), person)).toEqual(NOTHING);
    expect(await contactActivityStats({ accountId: A }, person)).toBeNull();
    expect(await contactActivityStats({ accountId: A, userId: ownerA }, person)).toBeNull();
  });

  it('answers null when the counts fail, and logs no content', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(getWorkerPrisma(), '$transaction').mockRejectedValueOnce(Object.assign(new Error('SECRET words'), { code: 'P2010' }));
    expect(await contactActivityStats(owner, await contact())).toBeNull();
    expect(log.mock.calls.flat().join(' ')).toContain('P2010');
    expect(log.mock.calls.flat().join(' ')).not.toContain('SECRET');
  });

  it('counts 20,000 messages of one contact within its time limit', async () => {
    const person = await contact();
    const id = await chat(person);
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
      SELECT $1,$2,CASE WHEN n%2=0 THEN 'customer' ELSE 'agent' END,'text','test','delivered',now()-n*interval '5 minutes' FROM generate_series(1,20000) n`, [A, id]);
    expect(await contactActivityStats(agent, person)).toMatchObject({ status: 'active', messages_received: 10_000, messages_sent: 10_000 });
  });
});
