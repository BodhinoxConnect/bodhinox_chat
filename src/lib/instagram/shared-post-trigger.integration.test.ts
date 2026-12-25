// v2.4-b on a real PostgreSQL: the ig_shared_post flow trigger ("someone shares
// a post or reel with you in a DM"), behind IG_SHARE_TRIGGER_ENABLED. Deliveries
// are persisted and processed like the worker does; Meta is never called (fetch
// is stubbed). Proves:
//   - the migrated flows_trigger_type_check is validated, accepts ig_shared_post
//     (also under the app role) and still rejects anything unknown;
//   - with the switch on, a stored shared post starts exactly one run of the
//     workspace's own flow, and a redelivery starts no second one;
//   - nothing crosses workspaces, in either direction;
//   - a reply delay parks the run with a durable flow.timer before dispatch
//     returns, and nothing is sent yet; when it fires the first step is sent once;
//   - with the switch off the flow never starts and the default reply answers
//     as before; an Instagram-unsubscribed contact gets no run.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { dispatchInboundToFlows, handleFlowTimer } from '@/lib/flows/engine';
import { persistInstagramWebhook } from './webhook';
import { processInstagramWebhookJob } from './process-webhook';

const webhook = vi.hoisted(() => ({ dispatch: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: webhook.dispatch }));

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const accountA = randomUUID(), accountB = randomUUID(), accountC = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID(), ownerC = randomUUID();
const seed = String(Date.now()).slice(-9);
const igUserA = `81${seed}`, igUserB = `82${seed}`, igUserC = `83${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages'];
let owner: pg.Client;
let sharedFlowA = '', sharedFlowB = '', delayFlowC = '', defaultFlowA = '';
const receipts: string[] = [];
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function graphStub() {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/messages')) {
      const to = (JSON.parse(String(init?.body ?? '{}')) as { recipient?: { id?: string } }).recipient?.id;
      return json(200, { ...(to ? { recipient_id: to } : {}), message_id: `mid.${randomUUID()}` });
    }
    return json(404, { error: { message: 'unexpected', code: 100 } });
  });
}
const sends = (fetchMock: ReturnType<typeof graphStub>) => fetchMock.mock.calls.filter((c) => String(c[0]).includes('/messages'));

const nodes = (text: string) => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'hello' } },
  { node_key: 'hello', node_type: 'send_message', config: { text, next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];

async function addFlow(accountId: string, userId: string, triggerType: string, triggerConfig: Record<string, unknown>, text: string): Promise<string> {
  const flow = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,$3,$4,$5,'start','instagram') RETURNING id`, [accountId, userId, `${triggerType} flow`, triggerType, triggerConfig])).rows[0].id as string;
  const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,
      fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,1,$3,$4,'start','{}'::jsonb,'instagram',$5,$6) RETURNING id`,
    [accountId, flow, triggerType, triggerConfig, JSON.stringify(nodes(text)), userId])).rows[0].id as string;
  await owner.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
  return flow;
}

/** A DM carrying one shared post (Meta's ig_post attachment), with an optional caption. */
const sharedPostDm = (accountIgId: string, from: string, mid: string) =>
  ({ object: 'instagram', entry: [{ id: accountIgId, time: Date.now() + (++n), messaging: [{
    sender: { id: from }, recipient: { id: accountIgId }, timestamp: Date.now() - 1000,
    message: { mid, attachments: [{ type: 'ig_post', payload: { ig_post_media_id: `179${seed}${n}`, title: 'A caption', url: 'https://cdn.example.test/p.jpg' } }] } }] }] });

async function deliver(body: Record<string, unknown>): Promise<void> {
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
const identityOf = async (accountId: string, igsid: string) => (await owner.query(
  `SELECT i.contact_id, c.id AS conversation_id
   FROM contact_channel_identities i LEFT JOIN conversations c ON c.account_id=i.account_id AND c.contact_id=i.contact_id
   WHERE i.account_id=$1 AND i.external_id=$2`, [accountId, igsid])).rows[0] as { contact_id: string; conversation_id: string };
const runsOf = async (flowId: string) => (await owner.query(
  'SELECT id, contact_id, status, current_node_key, delay_until, vars FROM flow_runs WHERE flow_id=$1 ORDER BY started_at', [flowId])).rows as
  { id: string; contact_id: string; status: string; current_node_key: string; delay_until: Date | null; vars: Record<string, unknown> }[];

/** What the inbound job does for the stored message: offers it to the flows. */
async function dispatch(accountId: string, userId: string, igsid: string, mid: string) {
  const id = await identityOf(accountId, igsid);
  return withJobScope({ accountId, role: 'owner' }, () => dispatchInboundToFlows({
    accountId, userId, contactId: id.contact_id, conversationId: id.conversation_id,
    message: { kind: 'text', text: '', meta_message_id: mid }, isFirstInboundMessage: true,
  }));
}
/** Delivers a shared post from a new sender and dispatches it; returns the sender's contact. */
async function share(accountId: string, userId: string, accountIgId: string) {
  const sender = next('6'), mid = `mid-share-${sender}`;
  await deliver(sharedPostDm(accountIgId, sender, mid));
  const result = await dispatch(accountId, userId, sender, mid);
  return { sender, mid, result, contactId: (await identityOf(accountId, sender)).contact_id };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram shared-post trigger on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Shared post test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB, ownerC]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Share A',$2),($3,'Share B',$4),($5,'Share C',$6)", [accountA, ownerA, accountB, ownerB, accountC, ownerC]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($5,$6,'owner')", [accountA, ownerA, accountB, ownerB, accountC, ownerC]);
    for (const [accountId, userId, igUserId] of [[accountA, ownerA, igUserA], [accountB, ownerB, igUserB], [accountC, ownerC, igUserC]]) {
      await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,$3,$4,$5,$6)`, [accountId, igUserId, `shop${igUserId.slice(0, 2)}`, encrypt('test-only-ig-token'), SCOPES, userId]);
    }
    sharedFlowA = await addFlow(accountA, ownerA, 'ig_shared_post', { frequency: 'every_time' }, 'Thanks for sharing!');
    defaultFlowA = await addFlow(accountA, ownerA, 'default_reply', { frequency: 'every_time' }, 'Default reply');
    sharedFlowB = await addFlow(accountB, ownerB, 'ig_shared_post', { frequency: 'every_time' }, 'B thanks');
    delayFlowC = await addFlow(accountC, ownerC, 'ig_shared_post', { frequency: 'every_time', reply_delay_seconds: 60 }, 'Later');
  });
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      const accounts = [accountA, accountB, accountC];
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts]);
      if (receipts.length) {
        await owner.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
        await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      }
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB, ownerC]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('has the trigger check validated, with ig_shared_post, still rejecting anything unknown', async () => {
    const def = (await owner.query<{ def: string; valid: boolean }>(
      "SELECT pg_get_constraintdef(oid) AS def, convalidated AS valid FROM pg_constraint WHERE conname='flows_trigger_type_check'")).rows[0];
    expect(def.def).toContain("'ig_shared_post'");
    expect(def.valid).toBe(true);
    await expect(owner.query("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Bad','bogus_trigger')", [accountA, ownerA]))
      .rejects.toThrow(/flows_trigger_type_check/);
    // The app role (RLS, the account's own context) can save one.
    const inserted = await withTenant({ accountId: accountA, userId: ownerA, role: 'owner' }, (tx) => tx.$executeRaw`
      INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope)
      VALUES(${accountA}::uuid,${ownerA}::uuid,'Draft share','ig_shared_post','{"frequency":"every_time"}'::jsonb,'instagram')`);
    expect(inserted).toBe(1);
  });

  it('switch on: a shared post starts exactly one run of the workspace\'s own flow, and a redelivery none more', async () => {
    vi.stubEnv('IG_SHARE_TRIGGER_ENABLED', 'true');
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const { sender, mid, result, contactId } = await share(accountA, ownerA, igUserA);
    expect(result.consumed).toBe(true);
    // Stored with the marker and the url only: no title or media id.
    const stored = (await owner.query('SELECT content_type, interactive_payload FROM messages WHERE account_id=$1 AND message_id=$2', [accountA, mid])).rows[0];
    expect(stored.content_type).toBe('share');
    expect(stored.interactive_payload.ig).toMatchObject({ shared_post: true, url: 'https://cdn.example.test/p.jpg' });
    expect(JSON.stringify(stored.interactive_payload)).not.toContain('A caption');
    expect((await runsOf(sharedFlowA)).filter((r) => r.contact_id === contactId)).toHaveLength(1);
    expect((await runsOf(defaultFlowA)).filter((r) => r.contact_id === contactId)).toHaveLength(0);
    expect(sends(fetchMock)).toHaveLength(1);
    // The same message again (a redelivery) is stored once and queues no second inbound job, so no second run can start.
    await deliver(sharedPostDm(igUserA, sender, mid));
    const rows = (await owner.query('SELECT id FROM messages WHERE account_id=$1 AND message_id=$2', [accountA, mid])).rows;
    expect(rows).toHaveLength(1);
    expect((await owner.query("SELECT count(*)::int AS n FROM jobs WHERE type='inbound.actions' AND dedupe_key=$1", [`inbound:${rows[0].id}`])).rows[0].n).toBe(1);
    expect((await runsOf(sharedFlowA)).filter((r) => r.contact_id === contactId)).toHaveLength(1);
    expect(sends(fetchMock)).toHaveLength(1);
  });

  it('never crosses workspaces: B\'s flow never starts for A\'s share, nor A\'s for B\'s', async () => {
    vi.stubEnv('IG_SHARE_TRIGGER_ENABLED', 'true');
    vi.stubGlobal('fetch', graphStub());
    const a = await share(accountA, ownerA, igUserA);
    const b = await share(accountB, ownerB, igUserB);
    expect((await runsOf(sharedFlowA)).map((r) => r.contact_id)).toContain(a.contactId);
    expect((await runsOf(sharedFlowA)).map((r) => r.contact_id)).not.toContain(b.contactId);
    expect((await runsOf(sharedFlowB)).map((r) => r.contact_id)).toEqual([b.contactId]);
  });

  it('a reply delay parks the run on a durable flow.timer before dispatch returns, and sends nothing yet', async () => {
    vi.stubEnv('IG_SHARE_TRIGGER_ENABLED', 'true');
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const { result, contactId } = await share(accountC, ownerC, igUserC);
    expect(result.consumed).toBe(true);
    const runs = (await runsOf(delayFlowC)).filter((r) => r.contact_id === contactId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'active', delay_until: expect.any(Date) });
    expect(runs[0].vars).toMatchObject({ ig_reply_delay: 60 });
    expect((await owner.query("SELECT count(*)::int AS n FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [runs[0].id])).rows[0].n).toBe(1);
    expect(sends(fetchMock)).toHaveLength(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM outbound_intents WHERE account_id=$1', [accountC])).rows[0].n).toBe(0);
    // The timer comes due: the held shared-post run sends its first step exactly once.
    await owner.query("UPDATE flow_runs SET delay_until=now() - interval '1 second' WHERE id=$1", [runs[0].id]);
    const job = (await owner.query("SELECT payload FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [runs[0].id])).rows[0].payload as
      { runId: string; nodeKey: string; seq: number; kind: 'delay' | 'timeout' };
    const fire = () => withJobScope({ accountId: accountC, role: 'owner' }, () => handleFlowTimer({ accountId: accountC, ...job }));
    expect(await fire()).toBe('fired');
    expect(sends(fetchMock)).toHaveLength(1);
    expect((await owner.query('SELECT count(*)::int AS n FROM outbound_intents WHERE account_id=$1', [accountC])).rows[0].n).toBe(1);
    expect((await runsOf(delayFlowC)).find((r) => r.id === runs[0].id)?.current_node_key).not.toBe('hello');
    // The same timer again (a retried job) does nothing.
    expect(await fire()).toBe('stale');
    expect(sends(fetchMock)).toHaveLength(1);
  });

  it('left-c: a delayed reply whose 24 hours are over when it is due sends nothing', async () => {
    vi.stubEnv('IG_SHARE_TRIGGER_ENABLED', 'true');
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const { contactId } = await share(accountC, ownerC, igUserC);
    const run = (await runsOf(delayFlowC)).find((r) => r.contact_id === contactId)!;
    await owner.query("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id=(SELECT id FROM conversations WHERE contact_id=$1)", [contactId]);
    await owner.query("UPDATE conversations SET last_message_at=now() - interval '25 hours' WHERE contact_id=$1", [contactId]);
    await owner.query("UPDATE flow_runs SET delay_until=now() - interval '1 second' WHERE id=$1", [run.id]);
    const job = (await owner.query("SELECT payload FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [run.id])).rows[0].payload as
      { runId: string; nodeKey: string; seq: number; kind: 'delay' | 'timeout' };
    // The timer does fire (the test above sends with the same call); the closed window is what stops the send.
    expect(await withJobScope({ accountId: accountC, role: 'owner' }, () => handleFlowTimer({ accountId: accountC, ...job }))).toBe('fired');
    expect(sends(fetchMock)).toHaveLength(0);
    expect((await owner.query('SELECT status, end_reason FROM flow_runs WHERE id=$1', [run.id])).rows[0]).toEqual({ status: 'cancelled', end_reason: 'window_closed' });
    expect((await owner.query("SELECT payload->>'reason' AS reason FROM flow_run_events WHERE flow_run_id=$1 AND event_type='error'", [run.id])).rows).toEqual([{ reason: 'window_closed' }]);
  });

  it('switch off: the shared-post flow never starts and the default reply answers as before', async () => {
    vi.stubGlobal('fetch', graphStub());
    const { contactId } = await share(accountA, ownerA, igUserA);
    expect((await runsOf(sharedFlowA)).map((r) => r.contact_id)).not.toContain(contactId);
    expect((await runsOf(defaultFlowA)).filter((r) => r.contact_id === contactId)).toHaveLength(1);
  });

  it('an Instagram-unsubscribed contact gets no run', async () => {
    vi.stubEnv('IG_SHARE_TRIGGER_ENABLED', 'true');
    vi.stubGlobal('fetch', graphStub());
    const sender = next('6'), mid = `mid-share-${sender}`;
    await deliver(sharedPostDm(igUserA, sender, mid));
    const { contact_id: contactId } = await identityOf(accountA, sender);
    await owner.query('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [contactId]);
    await dispatch(accountA, ownerA, sender, mid);
    expect((await runsOf(sharedFlowA)).map((r) => r.contact_id)).not.toContain(contactId);
    expect((await runsOf(defaultFlowA)).map((r) => r.contact_id)).not.toContain(contactId);
  });
});
