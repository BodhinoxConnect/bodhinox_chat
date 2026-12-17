// igp-a on a real PostgreSQL: a reply under another comment is stored with its parent and, while the switch and the
// account's setting are on, starts no flow, rule or job; it does not use up the person's first comment on the post;
// with either off it behaves as before. Also the settings service (role, plan, workspace, audit), the grants and the
// check. Meta is never called: only the queueing step runs.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { getAutomationSettings, updateAutomationSettings } from './automation-settings';
import { persistInstagramWebhook } from './webhook';
import { processInstagramWebhookJob } from './process-webhook';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SWITCH = 'INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED';
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', [SWITCH]: 'true',
};
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const admin = { accountId: accountA, userId: ownerA, role: 'owner' as const };
const agent = { accountId: accountA, userId: agentA, role: 'agent' as const };
const adminB = { accountId: accountB, userId: ownerB, role: 'owner' as const };
const seed = String(Date.now()).slice(-9);
const igUser = `83${seed}`;
const plan = `ig_none_${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
let owner: pg.Client;
let ig = '', flow = '';
const receipts: string[] = [];
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

async function deliver(value: Record<string, unknown>): Promise<void> {
  // A fresh entry time per delivery: a redelivered comment arrives as its own receipt.
  const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now() + ++n, changes: [{ field: 'comments', value }] }] };
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
const events = async (commentId: string) => (await owner.query<{ id: string; status: string; rule_id: string | null; flow_run_id: string | null; parent_comment_id: string | null }>(
  'SELECT id, private_reply_status AS status, rule_id, flow_run_id, parent_comment_id FROM instagram_comment_events WHERE comment_id=$1', [commentId])).rows;
const jobFor = async (eventId: string) => (await owner.query<{ payload: Record<string, unknown> }>(
  "SELECT payload FROM jobs WHERE type='instagram.private_reply' AND dedupe_key=$1", [`igpr:${eventId}`])).rows[0]?.payload;
const setting = async () => (await owner.query<{ v: boolean }>('SELECT ignore_thread_replies AS v FROM instagram_accounts WHERE id=$1', [ig])).rows[0].v;
const audits = async () => (await owner.query(
  "SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='instagram.automation_settings.update'", [accountA])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram replies under comments on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Thread reply test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, agentA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Thread replies A',$2),($3,'Thread replies B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')",
      [accountA, ownerA, agentA, accountB, ownerB]);
    ig = (await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'My.Shop',$3,$4,$5) RETURNING id`, [accountA, igUser, encrypt('test-only-ig-token'), SCOPES, ownerA])).rows[0].id;
    await owner.query(`INSERT INTO instagram_comment_rules(account_id,instagram_account_id,keywords,reply_text,created_by_user_id)
      VALUES($1,$2,ARRAY['price'],'Rule reply',$3)`, [accountA, ig, ownerA]);
    const trigger = { post_scope: 'any', include_keywords: ['price'] };
    flow = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,'Comment flow','ig_comment',$3,'start','instagram') RETURNING id`, [accountA, ownerA, trigger])).rows[0].id;
    const nodes = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'done' } }, { node_key: 'done', node_type: 'end', config: {} }];
    const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,
        fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,'ig_comment',$3,'start','{}'::jsonb,'instagram',$4,$5) RETURNING id`, [accountA, flow, trigger, JSON.stringify(nodes), ownerA])).rows[0].id;
    await owner.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'No Instagram','{"instagram":false}','{}')`, [plan]);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('No network in this test'); }));
    await owner.query("UPDATE instagram_accounts SET ignore_thread_replies=true, status='active' WHERE id=$1", [ig]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      if (receipts.length) {
        await owner.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
        await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      }
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('webhook', () => {
    const reply = () => ({ id: next('18'), text: 'price?', media: { id: next('17') }, from: { id: next('7'), username: 'fan' }, parent_id: next('19') });

    it('stores a thread reply once and starts nothing, though a rule and a flow match', async () => {
      const value = reply();
      await deliver(value);
      await deliver(value);
      const rows = await events(value.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'none', rule_id: null, flow_run_id: null, parent_comment_id: value.parent_id });
      expect(await jobFor(rows[0].id)).toBeUndefined();
    });

    it('still treats the person’s later top-level comment on the post as their first', async () => {
      const value = reply();
      await deliver(value);
      const top = { ...value, id: next('18'), parent_id: undefined };
      await deliver(top);
      const [event] = await events(top.id);
      expect(event).toMatchObject({ status: 'queued', parent_comment_id: null });
      expect(await jobFor(event.id)).toMatchObject({ flows: [{ flowId: flow, check: false }] });
    });

    it('once the setting or the switch is off, an ignored reply still does not use up the first comment, and a second one gets no second flow', async () => {
      for (const off of ['setting', 'switch']) {
        vi.stubEnv(SWITCH, 'true');
        await owner.query('UPDATE instagram_accounts SET ignore_thread_replies=true WHERE id=$1', [ig]);
        const value = reply();
        await deliver(value);
        if (off === 'setting') await owner.query('UPDATE instagram_accounts SET ignore_thread_replies=false WHERE id=$1', [ig]);
        else vi.stubEnv(SWITCH, '');
        const first = { ...value, id: next('18'), parent_id: undefined };
        await deliver(first);
        const [event] = await events(first.id);
        expect(await jobFor(event.id), off).toMatchObject({ flows: [{ flowId: flow, check: false }] });
        // The flow answered it: the next comment starts no flow and no rule DM.
        const run = (await owner.query<{ id: string }>("INSERT INTO flow_runs(account_id,flow_id,user_id,status) VALUES($1,$2,$3,'completed') RETURNING id", [accountA, flow, ownerA])).rows[0].id;
        await owner.query("UPDATE instagram_comment_events SET flow_run_id=$1, private_reply_status='sent' WHERE id=$2", [run, event.id]);
        const second = { ...value, id: next('18'), parent_id: undefined };
        await deliver(second);
        const [later] = await events(second.id);
        expect(later, off).toMatchObject({ status: 'no_rule', rule_id: null });
        expect(await jobFor(later.id), off).toBeUndefined();
      }
    });

    it('with the setting off all along, a reply that matched nothing still counts as the earlier comment', async () => {
      vi.stubEnv(SWITCH, '');
      const value = { ...reply(), text: 'hello' };
      await deliver(value);
      expect((await events(value.id))[0].status).toBe('no_rule');
      const top = { ...value, id: next('18'), text: 'price?', parent_id: undefined };
      await deliver(top);
      expect(await jobFor((await events(top.id))[0].id)).not.toHaveProperty('flows');
    });

    it('queues the flow as before with the switch off, or with the account setting off, and keeps the parent', async () => {
      vi.stubEnv(SWITCH, '');
      const off = reply();
      await deliver(off);
      vi.stubEnv(SWITCH, 'true');
      await owner.query('UPDATE instagram_accounts SET ignore_thread_replies=false WHERE id=$1', [ig]);
      const allowed = reply();
      await deliver(allowed);
      for (const value of [off, allowed]) {
        const [event] = await events(value.id);
        expect(event).toMatchObject({ status: 'queued', parent_comment_id: value.parent_id });
        expect(await jobFor(event.id)).toMatchObject({ flows: [{ flowId: flow, check: false }] });
      }
    });

    it('with the switch off, an earlier thread reply still makes a later comment a repeat', async () => {
      vi.stubEnv(SWITCH, '');
      const value = reply();
      await deliver(value);
      const top = { ...value, id: next('18'), parent_id: undefined };
      await deliver(top);
      const [event] = await events(top.id);
      // A repeat goes to the legacy rule, not the flow.
      expect(event).toMatchObject({ status: 'queued', rule_id: expect.any(String) });
      expect(await jobFor(event.id)).not.toHaveProperty('flows');
    });

    it('counts a thread reply that queued or started a flow before the switch was on as the earlier comment', async () => {
      for (const started of [false, true]) {
        vi.stubEnv(SWITCH, '');
        const value = reply();
        await deliver(value);
        const [before] = await events(value.id);
        expect(await jobFor(before.id)).toHaveProperty('flows');
        if (started) {
          const run = (await owner.query<{ id: string }>("INSERT INTO flow_runs(account_id,flow_id,user_id,status) VALUES($1,$2,$3,'completed') RETURNING id", [accountA, flow, ownerA])).rows[0].id;
          await owner.query("UPDATE instagram_comment_events SET flow_run_id=$1, private_reply_status='sent' WHERE id=$2", [run, before.id]);
        }
        vi.stubEnv(SWITCH, 'true');
        const top = { ...value, id: next('18'), parent_id: undefined };
        await deliver(top);
        const [event] = await events(top.id);
        const job = await jobFor(event.id);
        if (started) {
          // The flow answered: no second flow, and no rule DM either.
          expect(event).toMatchObject({ status: 'no_rule', rule_id: null });
          expect(job).toBeUndefined();
        } else {
          expect(event).toMatchObject({ status: 'queued', rule_id: expect.any(String) });
          expect(job).not.toHaveProperty('flows');
        }
      }
    });

    it('skips the account’s own comment by username only while the switch is on, and never stores a username', async () => {
      const own = () => ({ id: next('18'), text: 'price', media: { id: next('17') }, from: { id: next('7'), username: 'my.shop' } });
      const skipped = own();
      await deliver(skipped);
      expect(await events(skipped.id)).toEqual([]);
      vi.stubEnv(SWITCH, '');
      const kept = own();
      await deliver(kept);
      const [event] = await events(kept.id);
      expect(event.status).toBe('queued');
      const stored = await owner.query('SELECT row_to_json(e)::text AS row FROM instagram_comment_events e WHERE id=$1', [event.id]);
      expect(stored.rows[0].row).not.toContain('my.shop');
      expect(JSON.stringify(await jobFor(event.id))).not.toContain('my.shop');
    });
  });

  describe('settings', () => {
    it('refuses an agent, another workspace, a disconnected account, the switch off and a plan without Instagram, and writes nothing', async () => {
      const change = { ignoreThreadReplies: false };
      await expect(updateAutomationSettings(agent, ig, change)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(getAutomationSettings(adminB, ig)).rejects.toMatchObject({ code: 'not_found' });
      await expect(updateAutomationSettings(adminB, ig, change)).rejects.toMatchObject({ code: 'not_found' });
      await owner.query("UPDATE instagram_accounts SET status='disconnected' WHERE id=$1", [ig]);
      await expect(updateAutomationSettings(admin, ig, change)).rejects.toMatchObject({ code: 'instagram_account_disconnected' });
      await owner.query("UPDATE instagram_accounts SET status='active' WHERE id=$1", [ig]);
      vi.stubEnv(SWITCH, '');
      await expect(getAutomationSettings(admin, ig)).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      await expect(updateAutomationSettings(admin, ig, change)).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      vi.stubEnv(SWITCH, 'true');
      await owner.query('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [accountA, plan]);
      try {
        await expect(updateAutomationSettings(admin, ig, change)).rejects.toBeInstanceOf(PlanLimitError);
      } finally {
        await owner.query('DELETE FROM account_subscriptions WHERE account_id=$1', [accountA]);
      }
      expect(await setting()).toBe(true);
      expect(await audits()).toEqual([]);
    });

    it('lets an admin change it, with one audit row, and any member read it', async () => {
      expect(await getAutomationSettings(agent, ig)).toEqual({ instagramAccountId: ig, ignoreThreadReplies: true });
      expect(await updateAutomationSettings(admin, ig, { ignoreThreadReplies: false })).toEqual({ instagramAccountId: ig, ignoreThreadReplies: false });
      expect(await setting()).toBe(false);
      expect(await audits()).toEqual([{ user_id: ownerA, resource_id: ig, metadata: { ignore_thread_replies: false } }]);
    });
  });

  it('the app role reads the setting and writes neither column; the check refuses a parent id that is not digits', async () => {
    const read = await withTenant(admin, (tx) => tx.$queryRaw<{ v: boolean }[]>`SELECT ignore_thread_replies AS v FROM instagram_accounts WHERE id=${ig}::uuid`);
    expect(read).toEqual([{ v: true }]);
    await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE instagram_accounts SET ignore_thread_replies=false WHERE id=${ig}::uuid`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE instagram_comment_events SET parent_comment_id='1' WHERE instagram_account_id=${ig}::uuid`)).rejects.toThrow(/permission denied/);
    await expect(withTenant({ accountId: accountA, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,parent_comment_id)
      VALUES(${accountA}::uuid,${ig}::uuid,${next('18')},'abc')`, getWorkerPrisma())).rejects.toThrow(/parent_comment_id_check/);
  });
});
