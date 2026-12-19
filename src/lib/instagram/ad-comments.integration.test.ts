// v2.4-c on a real PostgreSQL: "any ad" comment triggers. A delivered comment whose webhook carries Meta's media.ad_id
// is stored with the ad id and, with IG_AD_COMMENTS_ENABLED on, starts the workspace's any-ad flow once. Proves: the
// switch-off path starts no any-ad flow (no fallback to any post) and still stores the ad id; non-ad comments and
// existing scopes behave as before; an ad run never resolves a "next post" trigger; the ad id never starts another
// workspace's flow and is not readable across workspaces (RLS); the column's check constraint is validated.
// Meta is never called: fetch is stubbed per test.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { persistInstagramWebhook } from './webhook';
import { processInstagramWebhookJob } from './process-webhook';
import { handlePrivateReplyJob } from './private-reply';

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
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
const igUserA = `85${seed}`, igUserB = `86${seed}`;
const AD_ID = `1202${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
let owner: pg.Client;
let igA = '';
const receipts: string[] = [];
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function graphStub(media: { id: string; timestamp: string }[] = []) {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/replies')) return json(200, { id: `179${seed}${String(++n).padStart(4, '0')}` });
    if (url.includes('/messages')) {
      const to = (JSON.parse(String(init?.body ?? '{}')) as { recipient?: { id?: string } }).recipient?.id;
      return json(200, { ...(to ? { recipient_id: to } : {}), message_id: `mid.${randomUUID()}` });
    }
    if (url.includes('/media')) return json(200, { data: media });
    return json(404, { error: { message: 'unexpected', code: 100 } });
  });
}
const messagesSent = (fetchMock: ReturnType<typeof graphStub>) => fetchMock.mock.calls.filter((c) => String(c[0]).includes('/messages')).length;

const NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
  { node_key: 'pr', node_type: 'ig_private_reply', config: { text: 'Here is the offer', opt_in_label: '', next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];

const flowsMade: string[] = [];
async function addFlow(accountId: string, userId: string, triggerConfig: Record<string, unknown>, extraTriggers: unknown[] = []): Promise<string> {
  const flow = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,extra_triggers,entry_node_id,channel_scope)
    VALUES($1,$2,'Ad comment flow','ig_comment',$3,$4,'start','instagram') RETURNING id`,
  [accountId, userId, triggerConfig, JSON.stringify(extraTriggers)])).rows[0].id as string;
  const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,
      fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,1,'ig_comment',$3,$4,'start','{}'::jsonb,'instagram',$5,$6) RETURNING id`,
  [accountId, flow, triggerConfig, JSON.stringify(extraTriggers), JSON.stringify(NODES), userId])).rows[0].id as string;
  await owner.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
  flowsMade.push(flow);
  return flow;
}
/** Each test starts with no live flows in either workspace. */
const retireFlows = () => owner.query("UPDATE flows SET status='archived' WHERE id=ANY($1::uuid[])", [flowsMade]);

async function deliver(body: Record<string, unknown>): Promise<void> {
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
const comment = (accountIgId: string, value: Record<string, unknown>) =>
  ({ object: 'instagram', entry: [{ id: accountIgId, time: Date.now(), changes: [{ field: 'comments', value }] }] });
const adComment = (accountIgId: string, id: string, media: string, from: string, adId = AD_ID) =>
  comment(accountIgId, { id, text: 'Interested', media: { id: media, ad_id: adId, ad_title: 'Winter sale', original_media_id: next('17') }, from: { id: from } });
const eventOf = async (commentId: string) => (await owner.query(
  `SELECT id, account_id, private_reply_status AS status, flow_run_id, ad_id FROM instagram_comment_events WHERE comment_id=$1`, [commentId])).rows[0] as
  { id: string; account_id: string; status: string; flow_run_id: string | null; ad_id: string | null } | undefined;
const jobPayload = async (eventId: string) => (await owner.query(
  "SELECT payload FROM jobs WHERE type='instagram.private_reply' AND dedupe_key=$1", [`igpr:${eventId}`])).rows[0]?.payload as Record<string, unknown> | undefined;
const jobCount = async (eventId: string) => (await owner.query(
  "SELECT count(*)::int AS n FROM jobs WHERE type='instagram.private_reply' AND payload->>'eventId'=$1", [eventId])).rows[0].n as number;
const runJob = (accountId: string, payload: Record<string, unknown>) =>
  withJobScope({ accountId, role: 'owner' }, () => handlePrivateReplyJob(accountId, payload));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram ad comments (v2.4-c) on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Ad comment test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Ad comments A',$2),($3,'Ad comments B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, ownerA, accountB, ownerB]);
    const addAccount = async (accountId: string, userId: string, igUserId: string) => (await owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [accountId, igUserId, encrypt('test-only-ig-token'), SCOPES, userId])).rows[0].id as string;
    igA = await addAccount(accountA, ownerA, igUserA);
    await addAccount(accountB, ownerB, igUserB);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    await retireFlows();
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      if (receipts.length) {
        await owner.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
        await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      }
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('switch on: an ad comment starts the any-ad flow once, stores the ad id and carries it in the run', async () => {
    vi.stubEnv('IG_AD_COMMENTS_ENABLED', 'true');
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const adFlow = await addFlow(accountA, ownerA, { post_scope: 'any', any_ad: true });
    const commentId = next('18'), media = next('17');
    const body = adComment(igUserA, commentId, media, next('7'));
    await deliver(body);
    const event = (await eventOf(commentId))!;
    expect(event).toMatchObject({ status: 'queued', ad_id: AD_ID });
    const payload = (await jobPayload(event.id))!;
    expect(payload).toMatchObject({ eventId: event.id, flows: [{ flowId: adFlow, check: false }] });
    expect(JSON.stringify(payload)).not.toContain('Winter sale');
    expect(await jobCount(event.id)).toBe(1);

    await runJob(accountA, payload);
    const linked = (await eventOf(commentId))!;
    expect(linked).toMatchObject({ status: 'sent', flow_run_id: expect.any(String) });
    const run = (await owner.query('SELECT flow_id, vars FROM flow_runs WHERE id=$1', [linked.flow_run_id])).rows[0];
    expect(run.flow_id).toBe(adFlow);
    expect(run.vars).toMatchObject({ ig_comment_id: commentId, ig_media_id: media, ig_ad_id: AD_ID });
    expect(messagesSent(fetchMock)).toBe(1);

    // The same webhook again: the comment exists, nothing new is queued or sent.
    await deliver(body);
    await runJob(accountA, payload);
    expect(await jobCount(event.id)).toBe(1);
    expect(messagesSent(fetchMock)).toBe(1);
    expect((await owner.query('SELECT count(*)::int AS n FROM flow_runs WHERE flow_id=$1', [adFlow])).rows[0].n).toBe(1);
  });

  it('switch on: a non-ad comment skips the any-ad flow; any-post and specific flows behave as before', async () => {
    vi.stubEnv('IG_AD_COMMENTS_ENABLED', 'true');
    vi.stubGlobal('fetch', graphStub());
    const media = next('17');
    const adFlow = await addFlow(accountA, ownerA, { post_scope: 'any', any_ad: true });
    const anyFlow = await addFlow(accountA, ownerA, { post_scope: 'any' });
    const specificFlow = await addFlow(accountA, ownerA, { post_scope: 'specific', media_ids: [media] });

    const plain = next('18');
    await deliver(comment(igUserA, { id: plain, text: 'Hi', media: { id: media }, from: { id: next('7') } }));
    const plainEvent = (await eventOf(plain))!;
    expect(plainEvent.ad_id).toBeNull();
    expect((await jobPayload(plainEvent.id))?.flows).toEqual([{ flowId: specificFlow, check: false }, { flowId: anyFlow, check: false }]);

    // An ad comment: the any-ad flow ranks after specific posts and before any post; any post still matches it.
    const ad = next('18');
    await deliver(adComment(igUserA, ad, media, next('7')));
    const adEvent = (await eventOf(ad))!;
    expect((await jobPayload(adEvent.id))?.flows).toEqual([
      { flowId: specificFlow, check: false }, { flowId: adFlow, check: false }, { flowId: anyFlow, check: false }]);
  });

  it('switch off: an ad comment starts no any-ad flow, still stores the ad id, and any post works as today', async () => {
    vi.stubGlobal('fetch', graphStub());
    const adFlow = await addFlow(accountA, ownerA, { post_scope: 'any', any_ad: true });
    const lone = next('18');
    await deliver(adComment(igUserA, lone, next('17'), next('7')));
    const loneEvent = (await eventOf(lone))!;
    expect(loneEvent).toMatchObject({ status: 'no_rule', ad_id: AD_ID });
    expect(await jobPayload(loneEvent.id)).toBeUndefined();

    const anyFlow = await addFlow(accountA, ownerA, { post_scope: 'any' });
    const withAny = next('18');
    await deliver(adComment(igUserA, withAny, next('17'), next('7')));
    const anyEvent = (await eventOf(withAny))!;
    expect(anyEvent).toMatchObject({ status: 'queued', ad_id: AD_ID });
    const payload = (await jobPayload(anyEvent.id))!;
    expect(payload.flows).toEqual([{ flowId: anyFlow, check: false }]);
    expect(JSON.stringify(payload)).not.toContain(adFlow);
    // The run of an any-post flow carries no ad id while the switch is off.
    await runJob(accountA, payload);
    const run = (await owner.query('SELECT vars FROM flow_runs WHERE id=$1', [(await eventOf(withAny))!.flow_run_id])).rows[0];
    expect(run.vars).not.toHaveProperty('ig_ad_id');
  });

  it('an ad run never resolves a "next post" trigger of the same flow', async () => {
    vi.stubEnv('IG_AD_COMMENTS_ENABLED', 'true');
    vi.stubGlobal('fetch', graphStub());
    const nextAfter = new Date(Date.now() - 60_000).toISOString();
    const flow = await addFlow(accountA, ownerA, { post_scope: 'any', any_ad: true },
      [{ trigger_type: 'ig_comment', config: { post_scope: 'next', next_after: nextAfter } }]);
    const ad = next('18'), adMedia = next('17');
    await deliver(adComment(igUserA, ad, adMedia, next('7')));
    const adPayload = (await jobPayload((await eventOf(ad))!.id))!;
    expect(adPayload.flows).toEqual([{ flowId: flow, check: false }]);
    await runJob(accountA, adPayload);
    expect((await eventOf(ad))!.flow_run_id).not.toBeNull();

    // A comment on a real new post is still a "next post" candidate: the ad run did not resolve it.
    const real = next('18');
    await deliver(comment(igUserA, { id: real, text: 'Hi', media: { id: next('17') }, from: { id: next('7') } }));
    expect((await jobPayload((await eventOf(real))!.id))?.flows).toEqual([{ flowId: flow, check: true, trigger: 1 }]);
  });

  it('switch on: a "next post" flow resolves to a boosted new post whose first comment comes through the ad', async () => {
    vi.stubEnv('IG_AD_COMMENTS_ENABLED', 'true');
    const nextAfter = new Date(Date.now() - 60_000).toISOString();
    const post = next('17');
    vi.stubGlobal('fetch', graphStub([{ id: post, timestamp: new Date().toISOString() }]));
    const flow = await addFlow(accountA, ownerA, { post_scope: 'next', next_after: nextAfter });
    const ad = next('18');
    await deliver(adComment(igUserA, ad, post, next('7')));
    const adPayload = (await jobPayload((await eventOf(ad))!.id))!;
    expect(adPayload.flows).toMatchObject([{ flowId: flow, check: true }]);
    await runJob(accountA, adPayload);
    const linked = (await eventOf(ad))!;
    expect(linked.flow_run_id).not.toBeNull();
    // The run came from the "next post" trigger, not an any-ad one: no ad marker, so it resolves the next post.
    const run = (await owner.query('SELECT vars FROM flow_runs WHERE id=$1', [linked.flow_run_id])).rows[0];
    expect(run.vars).not.toHaveProperty('ig_ad_id');

    const later = next('18');
    await deliver(adComment(igUserA, later, post, next('7')));
    expect((await jobPayload((await eventOf(later))!.id))?.flows).toEqual([{ flowId: flow, check: false }]);
  });

  it('the ad id starts only the flow of the workspace that owns the account, and RLS hides the row from others', async () => {
    vi.stubEnv('IG_AD_COMMENTS_ENABLED', 'true');
    vi.stubGlobal('fetch', graphStub());
    const flowA = await addFlow(accountA, ownerA, { post_scope: 'any', any_ad: true });
    const flowB = await addFlow(accountB, ownerB, { post_scope: 'any', any_ad: true });
    const commentId = next('18');
    await deliver(adComment(igUserA, commentId, next('17'), next('7')));
    const event = (await eventOf(commentId))!;
    expect(event.account_id).toBe(accountA);
    const payload = (await jobPayload(event.id))!;
    expect(payload.flows).toEqual([{ flowId: flowA, check: false }]);
    expect(JSON.stringify(payload)).not.toContain(flowB);
    const seenByB = await withTenant({ accountId: accountB, role: 'owner' }, (tx) => tx.$queryRaw<{ ad_id: string | null }[]>`
      SELECT ad_id FROM instagram_comment_events WHERE comment_id=${commentId}`);
    expect(seenByB).toEqual([]);
    const seenByA = await withTenant({ accountId: accountA, role: 'owner' }, (tx) => tx.$queryRaw<{ ad_id: string | null }[]>`
      SELECT ad_id FROM instagram_comment_events WHERE comment_id=${commentId}`);
    expect(seenByA).toEqual([{ ad_id: AD_ID }]);
  });

  it('the ad id check is validated: digits only, at most 32, null allowed', async () => {
    const [constraint] = (await owner.query(`SELECT convalidated FROM pg_constraint
      WHERE conrelid='instagram_comment_events'::regclass AND conname='instagram_comment_events_ad_id_check'`)).rows;
    expect(constraint).toEqual({ convalidated: true });
    const insert = (adId: string | null) => owner.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,ad_id)
      VALUES($1,$2,$3,$4,$5)`, [accountA, igA, next('18'), next('17'), adId]);
    await expect(insert('abc')).rejects.toThrow(/instagram_comment_events_ad_id_check/);
    await expect(insert('1'.repeat(33))).rejects.toThrow(/instagram_comment_events_ad_id_check/);
    await expect(insert(null)).resolves.toBeTruthy();
    await expect(insert('1'.repeat(32))).resolves.toBeTruthy();
  });
});
