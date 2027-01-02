// Stage 2C on a real PostgreSQL: comment flows. A delivered comment is
// recorded and queued like the worker does, then the private-reply job starts
// the ig_comment flow. Proves: the run starts once and the private reply goes
// out once per comment (shared intent with the legacy rule, which is skipped);
// the opening-button tap opens the window and resumes the run; a run that
// resumes past 24 hours ends with window_closed; the hourly guard holds the
// reply back; the account's own comments are ignored; and nothing crosses
// workspaces. Meta is never called: fetch is stubbed per test.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { dispatchInboundToFlows, handleFlowTimer, startCommentFlow } from '@/lib/flows/engine';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { moveEvent, OPENER_VAR, skipOpener } from '@/lib/flows/engine/opener';
import { isLimitWait, limitWaitRun } from '@/lib/flows/limit-wait';
import { saveInboxSettings } from '@/lib/inbox/inbox-settings';
import { applyInboundLifecycle } from '@/lib/inbox/lifecycle';
import { createRoutingRule, deleteRoutingRule } from '@/lib/inbox/routing';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { updateAutomationSettings } from './automation-settings';
import { persistInstagramWebhook } from './webhook';
import { processInstagramWebhookJob, recordCatchupComment } from './process-webhook';
import { PRIVATE_REPLY_HOURLY_GUARD, handlePrivateReplyJob, runCommentFlowJob } from './private-reply';

const webhook = vi.hoisted(() => ({ dispatch: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: webhook.dispatch }));
/** What another worker does between the plan of a send and its intent. */
const between = vi.hoisted(() => ({ run: null as null | ((key: string) => Promise<unknown>) }));
vi.mock('@/lib/jobs/dispatch', async (original) => {
  const real = await original<typeof import('@/lib/jobs/dispatch')>();
  return { ...real, dispatchOnce: (async (account, key, ...rest) => { await between.run?.(key); return real.dispatchOnce(account, key, ...rest); }) as typeof real.dispatchOnce };
});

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
const igUserA = `81${seed}`, igUserA2 = `84${seed}`, igUserB = `82${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
let owner: pg.Client;
let igA = '', igA2 = '', igB = '', flowA = '', flowB = '';
const receipts: string[] = [];
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** Graph stub: messages, comment replies and the media list; every call is recorded. */
function graphStub() {
  return vi.fn(async (input: string | URL, _init?: RequestInit) => {
    void _init;
    const url = String(input);
    if (url.includes('/replies')) return json(200, { id: `179${seed}${String(++n).padStart(4, '0')}` });
    // A direct send echoes its recipient; a private reply (recipient.comment_id) has no recipient_id here, as if the commenter's IGSID were the comment's sender id.
    if (url.includes('/messages')) {
      const to = (JSON.parse(String(_init?.body ?? '{}')) as { recipient?: { id?: string } }).recipient?.id;
      return json(200, { ...(to ? { recipient_id: to } : {}), message_id: `mid.${randomUUID()}` });
    }
    if (url.includes('/media')) return json(200, { data: [] });
    return json(404, { error: { message: 'unexpected', code: 100 } });
  });
}
const calls = (fetchMock: ReturnType<typeof graphStub>, part: string) =>
  fetchMock.mock.calls.filter((c) => String(c[0]).includes(part)).map((c) => JSON.parse(String(c[1]?.body ?? "{}")));

const NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
  { node_key: 'pr', node_type: 'ig_private_reply',
    config: { text: 'Want the link?', opt_in_label: 'Send it', next_node_key: 'link', timeout_minutes: 60, after_timeout: 'link' } },
  { node_key: 'link', node_type: 'send_message', config: { text: 'https://shop.example/x', next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];

async function addFlow(accountId: string, userId: string, triggerConfig: Record<string, unknown>, nodes: unknown[] = NODES, trigger = 'ig_comment'): Promise<string> {
  const flow = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,'Comment flow',$4,$3,'start','instagram') RETURNING id`, [accountId, userId, triggerConfig, trigger])).rows[0].id as string;
  const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,
      fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,1,$6,$3,'start','{}'::jsonb,'instagram',$4,$5) RETURNING id`,
    [accountId, flow, triggerConfig, JSON.stringify(nodes), userId, trigger])).rows[0].id as string;
  await owner.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
  return flow;
}

async function deliver(body: Record<string, unknown>): Promise<void> {
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
const comment = (accountIgId: string, value: Record<string, unknown>) =>
  ({ object: 'instagram', entry: [{ id: accountIgId, time: Date.now(), changes: [{ field: 'comments', value }] }] });
const eventOf = async (commentId: string) => (await owner.query(
  `SELECT id, account_id, private_reply_status AS status, flow_run_id, public_reply_id, opted_in_at, rule_id
   FROM instagram_comment_events WHERE comment_id=$1`, [commentId])).rows[0] as
  { id: string; account_id: string; status: string; flow_run_id: string | null; public_reply_id: string | null; opted_in_at: Date | null; rule_id: string | null } | undefined;
const jobPayload = async (eventId: string) => (await owner.query(
  "SELECT payload FROM jobs WHERE type='instagram.private_reply' AND dedupe_key=$1", [`igpr:${eventId}`])).rows[0]?.payload as Record<string, unknown> | undefined;
const runOf = async (id: string) => (await owner.query(
  'SELECT id, flow_id, contact_id, conversation_id, status, end_reason, current_node_key, transition_seq, delay_until, vars FROM flow_runs WHERE id=$1', [id])).rows[0];
const intent = async (accountId: string, key: string) => (await owner.query(
  'SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountId}:${key}`])).rows[0]?.status ?? null;
const runJob = (accountId: string, payload: Record<string, unknown>) =>
  withJobScope({ accountId, role: 'owner' }, () => handlePrivateReplyJob(accountId, payload));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram comment flows on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Comment flow test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Comment flows A',$2),($3,'Comment flows B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, ownerA, accountB, ownerB]);
    const addAccount = async (accountId: string, userId: string, igUserId: string) => (await owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [accountId, igUserId, encrypt('test-only-ig-token'), SCOPES, userId])).rows[0].id as string;
    igA = await addAccount(accountA, ownerA, igUserA);
    igA2 = await addAccount(accountA, ownerA, igUserA2);
    igB = await addAccount(accountB, ownerB, igUserB);
    // A legacy rule that also matches: the flow must take the comment, and the rule must not send a second reply.
    await owner.query(`INSERT INTO instagram_comment_rules(account_id,instagram_account_id,keywords,reply_text,created_by_user_id)
      VALUES($1,$2,ARRAY['price'],'Rule reply',$3)`, [accountA, igA, ownerA]);
    flowA = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['price'], public_replies: ['Sent you a DM'] });
    flowB = await addFlow(accountB, ownerB, { post_scope: 'any' });
  });
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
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

  it('a comment starts the flow once: public reply, one private reply with the opening button, legacy rule skipped', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const commentId = next('18'), commenter = next('7'), media = next('17');
    await deliver(comment(igUserA, { id: commentId, text: 'PRICE please', media: { id: media }, from: { id: commenter } }));
    const event = (await eventOf(commentId))!;
    expect(event).toMatchObject({ status: 'queued', rule_id: null, flow_run_id: null });
    const payload = (await jobPayload(event.id))!;
    expect(payload).toMatchObject({ eventId: event.id, flows: [{ flowId: flowA, check: false }], fallbackRuleId: expect.any(String) });
    expect(JSON.stringify(payload)).not.toContain('PRICE');

    await runJob(accountA, payload);
    const linked = (await eventOf(commentId))!;
    expect(linked).toMatchObject({ status: 'sent', flow_run_id: expect.any(String), public_reply_id: expect.stringMatching(/^\d+$/) });
    const run = await runOf(linked.flow_run_id!);
    expect(run).toMatchObject({ flow_id: flowA, status: 'active', current_node_key: 'pr' });
    expect(run.vars).toMatchObject({ ig_comment_event_id: event.id, ig_comment_id: commentId, ig_media_id: media });
    const privateReplies = calls(fetchMock, '/messages');
    expect(privateReplies).toEqual([{ recipient: { comment_id: commentId },
      message: { text: 'Want the link?', quick_replies: [{ content_type: 'text', title: 'Send it', payload: `optin:${run.id}:pr` }] } }]);
    expect(calls(fetchMock, '/replies')).toEqual([{ message: 'Sent you a DM' }]);
    expect(await intent(accountA, `ig_private_reply:${commentId}`)).toBe('accepted');
    expect(await intent(accountA, `ig-comment-reply:${commentId}`)).toBe('accepted');

    // The job again (a retry), and the rule's own reply path: nothing more is sent.
    await runJob(accountA, payload);
    await runJob(accountA, { eventId: event.id });
    expect(calls(fetchMock, '/messages')).toHaveLength(1);
    expect((await owner.query('SELECT count(*)::int AS n FROM flow_runs WHERE flow_id=$1 AND contact_id=$2', [flowA, run.contact_id])).rows[0].n).toBe(1);

    // A second comment by the same person on the same post is not offered to the flow, and the rule
    // does not add a second DM either: the flow already answered this person on this post.
    const again = next('18');
    await deliver(comment(igUserA, { id: again, text: 'price?', media: { id: media }, from: { id: commenter } }));
    const second = (await eventOf(again))!;
    expect(second).toMatchObject({ status: 'no_rule', rule_id: null });
    expect(await jobPayload(second.id)).toBeUndefined();

    // Another person's repeat comment on a post no flow answered them on: the rule answers as before.
    const other = next('7'), otherMedia = next('17');
    await owner.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,private_reply_status)
      VALUES($1,$2,$3,$4,$5,'no_rule')`, [accountA, igA, next('18'), otherMedia, other]);
    const repeat = next('18');
    await deliver(comment(igUserA, { id: repeat, text: 'price', media: { id: otherMedia }, from: { id: other } }));
    const ruled = (await eventOf(repeat))!;
    expect(ruled).toMatchObject({ status: 'queued', rule_id: expect.any(String) });
    expect(await jobPayload(ruled.id)).toEqual({ accountId: accountA, eventId: ruled.id });
  });

  it('over a public limit the run skips the public reply, logs it as a limit, and still sends the DM once (igp-b)', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    const commentId = next('18'), media = next('17');
    await owner.query('UPDATE instagram_accounts SET public_reply_post_limit=1 WHERE id=$1', [igA]);
    await owner.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,private_reply_status,public_reply_at)
      VALUES($1,$2,$3,$4,'no_rule',now())`, [accountA, igA, next('18'), media]);
    try {
      await deliver(comment(igUserA, { id: commentId, text: 'price', media: { id: media }, from: { id: next('7') } }));
      const payload = (await jobPayload((await eventOf(commentId))!.id))!;
      await runJob(accountA, payload);
      await runJob(accountA, payload);
      const event = (await eventOf(commentId))!;
      expect(event).toMatchObject({ status: 'sent', public_reply_id: null });
      expect(calls(fetchMock, '/replies')).toEqual([]);
      expect(calls(fetchMock, '/messages')).toHaveLength(1);
      expect(await intent(accountA, `ig-comment-reply:${commentId}`)).toBeNull();
      const logged = (await owner.query("SELECT event_type, payload->>'reason' AS reason FROM flow_run_events WHERE flow_run_id=$1 AND event_type IN ('error','limit_reached')",
        [event.flow_run_id])).rows;
      expect(logged).toEqual([{ event_type: 'limit_reached', reason: 'comment_reply_capped_post' }]);
    } finally {
      await owner.query('UPDATE instagram_accounts SET public_reply_post_limit=NULL WHERE id=$1', [igA]);
    }
  });

  it('two automations on one account answer in turn without the same wording twice in a row, trigger and step alike (v3.3-a)', async () => {
    const wordings = ['Sent you a DM', 'Look at your messages'];
    const step = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'say' } },
      { node_key: 'say', node_type: 'ig_comment_reply', config: { replies: wordings, next_node_key: 'pr' } }, ...NODES.slice(1)];
    const flows = [await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['turnone'], public_replies: wordings }),
      await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['turntwo'], exclude_mode: 'contains' }, step)];
    vi.stubEnv('IG_PUBLIC_REPLY_V2_ENABLED', 'true');
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    try {
      for (const word of ['turnone', 'turntwo', 'turnone', 'turntwo']) {
        const commentId = next('18');
        await deliver(comment(igUserA, { id: commentId, text: word, media: { id: next('17') }, from: { id: next('7') } }));
        const payload = (await jobPayload((await eventOf(commentId))!.id))!;
        await runJob(accountA, payload);
        await runJob(accountA, payload);
      }
      const posted = calls(fetchMock, '/replies').map((body) => (body as { message: string }).message);
      expect(posted).toEqual([wordings[0], wordings[1], wordings[0], wordings[1]]);
    } finally {
      await owner.query("UPDATE flows SET status='archived' WHERE id=ANY($1::uuid[])", [flows]);
    }
  });

  it('new keyword matching starts a flow only while its switch is on (v3.3-a)', async () => {
    const flow = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['catalogue'], include_mode: 'word', include_typos: true });
    try {
      const offered = async (text: string) => {
        const commentId = next('18');
        await deliver(comment(igUserA, { id: commentId, text, media: { id: next('17') }, from: { id: next('7') } }));
        return ((await jobPayload((await eventOf(commentId))!.id))?.flows as { flowId: string }[] | undefined)?.map((f) => f.flowId);
      };
      vi.stubEnv('IG_COMMENT_MATCH_V2_ENABLED', '');
      expect(await offered('catalogue')).toBeUndefined();
      vi.stubEnv('IG_COMMENT_MATCH_V2_ENABLED', 'true');
      expect(await offered('the catalogue?')).toEqual([flow]);
      expect(await offered('the catlogue?')).toEqual([flow]);
      expect(await offered('catalogues')).toEqual([flow]);
      expect(await offered('cataloguing')).toBeUndefined();
    } finally {
      await owner.query("UPDATE flows SET status='archived' WHERE id=$1", [flow]);
    }
  });

  it('a flow set to every matching comment starts again on the same person’s next comment on a post', async () => {
    // Its own flow and keyword (a published version is immutable), so the other tests' flow is untouched.
    const flowEvery = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['restock'], comment_frequency: 'every_comment' });
    try {
      const fetchMock = graphStub();
      vi.stubGlobal('fetch', fetchMock);
      const commenter = next('7'), media = next('17');
      const first = next('18');
      await deliver(comment(igUserA, { id: first, text: 'restock', media: { id: media }, from: { id: commenter } }));
      await runJob(accountA, (await jobPayload((await eventOf(first))!.id))!);
      const firstRun = (await eventOf(first))!.flow_run_id!;
      expect(await runOf(firstRun)).toMatchObject({ flow_id: flowEvery, status: 'active' });
      // The first run finishes (the person tapped and got the link, say).
      await owner.query("UPDATE flow_runs SET status='completed', ended_at=now(), end_reason='test_done' WHERE id=$1", [firstRun]);

      const again = next('18');
      await deliver(comment(igUserA, { id: again, text: 'restock again', media: { id: media }, from: { id: commenter } }));
      const second = (await eventOf(again))!;
      const payload = (await jobPayload(second.id))!;
      expect(payload).toMatchObject({ eventId: second.id, flows: [{ flowId: flowEvery, check: false }] });
      await runJob(accountA, payload);
      const secondRun = (await eventOf(again))!.flow_run_id!;
      expect(secondRun).toBeTruthy();
      expect(secondRun).not.toBe(firstRun);
      expect(await runOf(secondRun)).toMatchObject({ flow_id: flowEvery, status: 'active' });
      // One private reply per comment: two comments, two replies, each to its own comment.
      expect(calls(fetchMock, '/messages').map((b) => (b as { recipient: { comment_id?: string } }).recipient.comment_id))
        .toEqual([first, again]);
    } finally {
      await owner.query("UPDATE flow_runs SET status='cancelled', ended_at=now(), end_reason='test_done' WHERE flow_id=$1 AND status='active'", [flowEvery]);
      await owner.query("UPDATE flows SET status='archived' WHERE id=$1", [flowEvery]);
    }
  });

  it('the opening-button tap opens the window and resumes the run', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const commentId = next('18'), commenter = next('7');
    await deliver(comment(igUserA, { id: commentId, text: 'price', media: { id: next('17') }, from: { id: commenter } }));
    const event = (await eventOf(commentId))!;
    await runJob(accountA, (await jobPayload(event.id))!);
    const run = await runOf((await eventOf(commentId))!.flow_run_id!);
    // The tap arrives as a quick reply in the DM thread (stored as the customer's message).
    const mid = `mid-tap-${commenter}`;
    await deliver({ object: 'instagram', entry: [{ id: igUserA, time: Date.now(), messaging: [{
      sender: { id: commenter }, recipient: { id: igUserA }, timestamp: Date.now() - 1000,
      message: { mid, text: 'Send it', quick_reply: { payload: `optin:${run.id}:pr` } } }] }] });
    const result = await withJobScope({ accountId: accountA, role: 'owner' }, () => dispatchInboundToFlows({
      accountId: accountA, userId: ownerA, contactId: run.contact_id, conversationId: run.conversation_id,
      message: { kind: 'interactive_reply', reply_id: `optin:${run.id}:pr`, reply_title: 'Send it', meta_message_id: mid },
      isFirstInboundMessage: false,
    }));
    expect(result.consumed).toBe(true);
    expect((await runOf(run.id))).toMatchObject({ status: 'completed' });
    expect((await eventOf(commentId))!.opted_in_at).toBeInstanceOf(Date);
    const dms = calls(fetchMock, '/messages');
    expect(dms[dms.length - 1]).toEqual({ recipient: { id: commenter }, message: { text: 'https://shop.example/x' } });
  });

  it('a run that resumes past the 24-hour window ends with window_closed and sends nothing', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const commentId = next('18');
    await deliver(comment(igUserA, { id: commentId, text: 'price', media: { id: next('17') }, from: { id: next('7') } }));
    const event = (await eventOf(commentId))!;
    await runJob(accountA, (await jobPayload(event.id))!);
    const run = await runOf((await eventOf(commentId))!.flow_run_id!);
    const before = calls(fetchMock, '/messages').length;
    // The opening button was never tapped: the reply timeout moves the run on, and the customer never wrote.
    expect(await withJobScope({ accountId: accountA, role: 'owner' }, () => handleFlowTimer({
      accountId: accountA, runId: run.id, nodeKey: 'pr', seq: run.transition_seq, kind: 'timeout' }))).toBe('fired');
    expect(await runOf(run.id)).toMatchObject({ status: 'cancelled', end_reason: 'window_closed' });
    expect(calls(fetchMock, '/messages')).toHaveLength(before);
  });

  it('holds the private reply back at the hourly guard: the step waits and retries, nothing is sent', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    await owner.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,private_reply_status,private_reply_at)
      SELECT $1,$2,'19' || $3 || lpad(g::text,5,'0'),'sent',now() - interval '5 minutes' FROM generate_series(1,$4) g`,
    [accountA, igA2, seed, PRIVATE_REPLY_HOURLY_GUARD]);
    const commentId = next('18');
    await deliver(comment(igUserA2, { id: commentId, text: 'price', media: { id: next('17') }, from: { id: next('7') } }));
    const event = (await eventOf(commentId))!;
    await runJob(accountA, (await jobPayload(event.id))!);
    const held = (await eventOf(commentId))!;
    expect(held.status).toBe('queued');
    const run = await runOf(held.flow_run_id!);
    expect(run).toMatchObject({ status: 'active', current_node_key: 'pr', delay_until: expect.any(Date) });
    expect(calls(fetchMock, '/messages')).toHaveLength(0);
    expect((await owner.query("SELECT count(*)::int AS n FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [run.id])).rows[0].n).toBe(1);
  });

  it('while the owner limit holds the DM back, the person\'s own message is left to the automations and AI, and the DM goes out once (igp-b)', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    const scoped = <T,>(work: () => Promise<T>) => withJobScope({ accountId: accountA, role: 'owner' }, work);
    const freeHour = (ago: string) => owner.query(`UPDATE instagram_comment_events SET private_reply_at=now() - $2::interval
      WHERE instagram_account_id=$1 AND private_reply_at IS NOT NULL`, [igA, ago]);
    await freeHour('2 hours');
    await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=1 WHERE id=$1', [igA]);
    const flowEvery = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['limitword'], comment_frequency: 'every_comment' });
    const commentBy = async (commenter: string) => {
      const commentId = next('18');
      await deliver(comment(igUserA, { id: commentId, text: 'limitword', media: { id: next('17') }, from: { id: commenter } }));
      await runJob(accountA, (await jobPayload((await eventOf(commentId))!.id))!);
      return commentId;
    };
    const logged = async (runId: string, types: string[]) => (await owner.query(
      "SELECT event_type, payload->>'reason' AS reason FROM flow_run_events WHERE flow_run_id=$1 AND event_type=ANY($2) ORDER BY created_at", [runId, types])).rows;
    const fire = (run: { id: string; transition_seq: number }) => scoped(() => handleFlowTimer({
      accountId: accountA, runId: run.id, nodeKey: 'pr', seq: run.transition_seq, kind: 'delay' }));
    try {
      await commentBy(next('7'));
      const commenter = next('7');
      const held = await commentBy(commenter);
      const runId = (await eventOf(held))!.flow_run_id!;
      const run = await runOf(runId);
      expect(run).toMatchObject({ status: 'active', current_node_key: 'pr' });
      // One timer, at the slot an hour after the first DM, not in 10 minutes.
      expect(run.delay_until.getTime() - Date.now()).toBeGreaterThan(55 * 60_000);
      expect(calls(fetchMock, '/messages')).toHaveLength(1);

      const say = (mid: string) => scoped(() => dispatchInboundToFlows({ accountId: accountA, userId: ownerA, contactId: run.contact_id,
        conversationId: run.conversation_id, message: { kind: 'text', text: 'limitword hello?', meta_message_id: mid }, isFirstInboundMessage: false }));
      expect(await say(`mid-l1-${commenter}`)).toEqual({ consumed: false, flow_run_id: runId, outcome: 'no_match' });
      // The same message again is a duplicate, and no second run was started on the conversation.
      expect(await say(`mid-l1-${commenter}`)).toMatchObject({ consumed: true, outcome: 'duplicate_inbound_ignored' });
      expect((await owner.query('SELECT count(*)::int AS n FROM flow_runs WHERE conversation_id=$1', [run.conversation_id])).rows[0].n).toBe(1);

      // A second comment by the same person: no second DM, and the waiting run says so.
      const second = await commentBy(commenter);
      expect(await eventOf(second)).toMatchObject({ status: 'rejected', flow_run_id: null });
      expect(await logged(runId, ['limit_reached', 'error'])).toEqual([
        { event_type: 'limit_reached', reason: 'private_reply_rate_limited' }, { event_type: 'limit_reached', reason: 'new_comment_started_no_flow' }]);

      // Its time comes while the hour is still full: it waits again without a second event.
      await owner.query('UPDATE instagram_comment_events SET private_reply_wait_until=now() WHERE id=$1', [(await eventOf(held))!.id]);
      expect(await fire(run)).toBe('fired');
      const again = await runOf(runId);
      expect(again.delay_until).toBeInstanceOf(Date);
      expect(await logged(runId, ['limit_reached'])).toHaveLength(2);
      expect(await say(`mid-l2-${commenter}`)).toMatchObject({ consumed: false });

      // An ordinary delay (no limit wait on this transition) still takes the message.
      await owner.query("UPDATE flow_runs SET vars=vars || jsonb_build_object('ig_limit_wait', id::text || ':0') WHERE id=$1", [runId]);
      expect(await say(`mid-l3-${commenter}`)).toMatchObject({ consumed: true, outcome: 'waiting' });

      await freeHour('2 hours');
      await owner.query('UPDATE instagram_comment_events SET private_reply_wait_until=now() WHERE id=$1', [(await eventOf(held))!.id]);
      expect(await fire(again)).toBe('fired');
      expect(await fire(run)).toBe('stale');
      // The same timer run twice (a crashed worker) carries on from there and sends nothing more.
      await fire(again);
      expect(await eventOf(held)).toMatchObject({ status: 'sent' });
      expect(calls(fetchMock, '/messages').filter((b) => (b as { recipient: { comment_id?: string } }).recipient.comment_id === held)).toHaveLength(1);
      expect(await runOf(runId)).toMatchObject({ status: 'active', current_node_key: 'pr', delay_until: null });
    } finally {
      await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=NULL WHERE id=$1', [igA]);
      await owner.query("UPDATE flow_runs SET status='cancelled', ended_at=now(), end_reason='test_done' WHERE flow_id=$1 AND status='active'", [flowEvery]);
      await owner.query("UPDATE flows SET status='archived' WHERE id=$1", [flowEvery]);
    }
  });

  it('a higher owner limit gives a waiting run an earlier slot: the same one timer, moved (igp-b)', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    await owner.query("UPDATE instagram_comment_events SET private_reply_at=now() - interval '2 hours' WHERE instagram_account_id=$1 AND private_reply_at IS NOT NULL", [igA]);
    await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=1 WHERE id=$1', [igA]);
    const flowHigher = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['higherword'] });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 2; i++) {
        const commentId = next('18');
        await deliver(comment(igUserA, { id: commentId, text: 'higherword', media: { id: next('17') }, from: { id: next('7') } }));
        await runJob(accountA, (await jobPayload((await eventOf(commentId))!.id))!);
        ids.push(commentId);
      }
      const runId = (await eventOf(ids[1]))!.flow_run_id!;
      await updateAutomationSettings({ accountId: accountA, userId: ownerA, role: 'owner' }, igA, { dmHourlyLimit: 5 });
      const timers = (await owner.query("SELECT payload, run_at FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1 ORDER BY run_at", [runId])).rows;
      expect(timers).toHaveLength(1);
      expect(timers[0].run_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect((await runOf(runId)).delay_until).toEqual(timers[0].run_at);
      const fire = (p: { nodeKey: string; seq: number; kind: 'delay' }) => withJobScope({ accountId: accountA, role: 'owner' }, () => handleFlowTimer({ ...p, accountId: accountA, runId }));
      expect(await fire(timers[0].payload)).toBe('fired');
      expect(await eventOf(ids[1])).toMatchObject({ status: 'sent' });
      expect(calls(fetchMock, '/messages')).toHaveLength(2);
    } finally {
      await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=NULL WHERE id=$1', [igA]);
      await owner.query("UPDATE flow_runs SET status='cancelled', ended_at=now(), end_reason='test_done' WHERE flow_id=$1 AND status='active'", [flowHigher]);
      await owner.query("UPDATE flows SET status='archived' WHERE id=$1", [flowHigher]);
    }
  });

  /** isLimitWait on the stored run, checked against the SQL the inbox uses. */
  const limitWait = async (runId: string): Promise<boolean> => {
    const inCode = isLimitWait(await runOf(runId));
    const [row] = await withTenant({ accountId: accountA, role: 'owner' }, (tx) => tx.$queryRaw<{ w: boolean | null }[]>`
      SELECT ${limitWaitRun} AS w FROM flow_runs r WHERE r.id=${runId}::uuid`, getWorkerPrisma());
    expect(row.w).toBe(inCode);
    return inCode;
  };
  /** One DM an hour on igA, already used; returns the run of a new comment whose DM then has to wait. */
  const waitingRun = async (word: string, commenter: string): Promise<{ commentId: string; runId: string }> => {
    await owner.query("UPDATE instagram_comment_events SET private_reply_at=now() - interval '2 hours' WHERE instagram_account_id=$1 AND private_reply_at IS NOT NULL", [igA]);
    await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=1 WHERE id=$1', [igA]);
    let commentId = '';
    for (const from of [next('7'), commenter]) {
      commentId = next('18');
      await deliver(comment(igUserA, { id: commentId, text: word, media: { id: next('17') }, from: { id: from } }));
      await runJob(accountA, (await jobPayload((await eventOf(commentId))!.id))!);
    }
    const runId = (await eventOf(commentId))!.flow_run_id!;
    expect(await limitWait(runId)).toBe(true);
    return { commentId, runId };
  };
  /** The waiting DM's time has come and the hour is free. */
  const sendWaiting = async (commentId: string, runId: string) => {
    await owner.query("UPDATE instagram_comment_events SET private_reply_at=now() - interval '2 hours' WHERE instagram_account_id=$1 AND private_reply_at IS NOT NULL", [igA]);
    await owner.query('UPDATE instagram_comment_events SET private_reply_wait_until=now() WHERE comment_id=$1', [commentId]);
    const { transition_seq: seq } = await runOf(runId);
    expect(await withJobScope({ accountId: accountA, role: 'owner' }, () => handleFlowTimer({ accountId: accountA, runId, nodeKey: 'pr', seq, kind: 'delay' }))).toBe('fired');
    expect(await eventOf(commentId)).toMatchObject({ status: 'sent' });
  };
  const limitsOff = async (flows: string[]) => {
    await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=NULL WHERE id=$1', [igA]);
    await owner.query("UPDATE flow_runs SET status='cancelled', ended_at=now(), end_reason='test_done' WHERE flow_id=ANY($1::uuid[]) AND status='active'", [flows]);
    await owner.query("UPDATE flows SET status='archived' WHERE id=ANY($1::uuid[])", [flows]);
  };
  /** The person's DM as the worker stores it, with its inbound.actions payload. */
  const writes = async (commenter: string, text: string, extra: Record<string, unknown> = {}) => {
    const mid = `mid-w-${next('5')}`;
    await deliver({ object: 'instagram', entry: [{ id: igUserA, time: Date.now(), messaging: [{
      sender: { id: commenter }, recipient: { id: igUserA }, timestamp: Date.now(), message: { mid, text, ...extra } }] }] });
    const payload = (await owner.query("SELECT payload FROM jobs WHERE type='inbound.actions' AND payload->>'metaMessageId'=$1", [mid])).rows[0].payload as Parameters<typeof processInboundActions>[0];
    const m = payload as unknown as { conversationId: string; contactId: string; messageId: string };
    return { payload, input: { accountId: accountA, conversationId: m.conversationId, contactId: m.contactId, messageId: m.messageId, text } };
  };
  const chat = async (id: string) => (await owner.query(
    'SELECT lifecycle_state, assigned_agent_id, first_response_due_at FROM conversations WHERE id=$1', [id])).rows[0];

  it('a limit wait is not carried into the next flow: its ordinary delay still holds the person\'s message (igp-b)', async () => {
    vi.stubGlobal('fetch', graphStub());
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    const target = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['nevertyped'] }, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'wait' } },
      { node_key: 'wait', node_type: 'smart_delay', config: { mode: 'duration', amount: 2, unit: 'hours', next_node_key: 'done' } },
      { node_key: 'done', node_type: 'end', config: {} }]);
    const first = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['connectword'] }, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
      { node_key: 'pr', node_type: 'ig_private_reply', config: { text: 'Here it is', next_node_key: 'go' } },
      { node_key: 'go', node_type: 'connect_flow', config: { flow_id: target } }]);
    try {
      const commenter = next('7');
      const { commentId, runId } = await waitingRun('connectword', commenter);
      const parkedAt = (await runOf(runId)).transition_seq;
      await sendWaiting(commentId, runId);
      expect(await runOf(runId)).toMatchObject({ status: 'completed', end_reason: 'connect_flow' });
      const { id: nextRun } = (await owner.query("SELECT id FROM flow_runs WHERE flow_id=$1 AND status='active' ORDER BY started_at DESC LIMIT 1", [target])).rows[0];
      // Parked by its own delay at the very sequence number the first run's limit wait had.
      expect(await runOf(nextRun)).toMatchObject({ current_node_key: 'wait', transition_seq: parkedAt, delay_until: expect.any(Date) });
      expect(await limitWait(nextRun)).toBe(false);

      const { payload, input } = await writes(commenter, 'hello?');
      expect(await withJobScope({ accountId: accountA, role: 'owner' }, () => dispatchInboundToFlows({ accountId: accountA, userId: ownerA,
        contactId: input.contactId, conversationId: input.conversationId, message: { kind: 'text', text: 'hello?', meta_message_id: `x-${commenter}` },
        isFirstInboundMessage: false }))).toMatchObject({ consumed: true, flow_run_id: nextRun, outcome: 'waiting' });
      // An ordinary delay owns the chat, as before.
      await processInboundActions(payload);
      expect(await applyInboundLifecycle(input)).toMatchObject({ state: 'bot', botOwned: true });
    } finally {
      await limitsOff([first, target]);
    }
  });

  it('a run parked by a limit wait does not own the chat: clock, away message and routing work, and the agent keeps it (igp-b)', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    const admin = { accountId: accountA, userId: ownerA, role: 'owner' as const };
    const flow = await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: ['ownerword'] });
    let rule = '';
    try {
      // Open one minute a week, on a day that is not today: always outside working hours.
      const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getUTCDay() + 3) % 7];
      await saveInboxSettings(admin, { timezone: 'UTC', working_hours: { [day]: [{ start: '09:00', end: '09:01' }] }, away_message_enabled: false,
        away_message: 'We are closed', auto_resolve_after_hours: null, sla_first_response_minutes: 10, instagram_away_message_enabled: true } as never);
      const commenter = next('7');
      const { commentId, runId } = await waitingRun('ownerword', commenter);
      const awayTexts = () => calls(fetchMock, '/messages').filter((b) => (b as { message: { text?: string } }).message.text === 'We are closed');

      const one = await writes(commenter, 'hello?');
      await processInboundActions(one.payload);
      expect(await chat(one.input.conversationId)).toMatchObject({ lifecycle_state: 'requesting', assigned_agent_id: null, first_response_due_at: expect.any(Date) });
      expect(awayTexts()).toEqual([{ recipient: { id: commenter }, message: { text: 'We are closed' } }]);

      rule = (await createRoutingRule(admin, { enabled: true, reassign_after_minutes: null, name: 'All', conditions: {}, assign_to: { mode: 'member', user_id: ownerA } })).id;
      const two = await writes(commenter, 'anyone there?');
      expect(await applyInboundLifecycle(two.input)).toMatchObject({ state: 'assigned', botOwned: false, botReplied: false, routedTo: ownerA, ruleId: rule });

      // The DM goes out later and the flow goes on (opening button, then the link): the chat stays with the agent.
      await sendWaiting(commentId, runId);
      expect(await runOf(runId)).toMatchObject({ status: 'active', current_node_key: 'pr', delay_until: null });
      expect(await chat(two.input.conversationId)).toMatchObject({ lifecycle_state: 'assigned', assigned_agent_id: ownerA });

      // Control: the same run, now waiting for an answer, owns an unassigned chat as before.
      expect(await limitWait(runId)).toBe(false);
      const three = await writes(commenter, 'hm');
      expect(await applyInboundLifecycle(three.input)).toMatchObject({ state: 'assigned', botOwned: true, routedTo: null });
      await owner.query('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [three.input.conversationId]);
      expect(await applyInboundLifecycle(three.input)).toMatchObject({ state: 'bot', botOwned: true, routedTo: null });
      expect(await chat(three.input.conversationId)).toMatchObject({ lifecycle_state: 'bot', first_response_due_at: null });

      await owner.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [three.input.conversationId, ownerA]);
      const tapped = await writes(commenter, 'Send it', { quick_reply: { payload: `optin:${runId}:pr` } });
      await processInboundActions(tapped.payload);
      expect(await runOf(runId)).toMatchObject({ status: 'completed' });
      expect(await chat(three.input.conversationId)).toMatchObject({ lifecycle_state: 'assigned', assigned_agent_id: ownerA });
    } finally {
      if (rule) await deleteRoutingRule(admin, rule);
      await owner.query('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [accountA]);
      await limitsOff([flow]);
    }
  });

  // Unified Login: Meta names a commenter by an id that differs from their DM IGSID; the private reply's
  // recipient_id is the IGSID. The commenter must end up as one contact whose replies continue the run.
  function unifiedStub(dmIgsid: string) {
    return vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/replies')) return json(200, { id: `179${seed}${String(++n).padStart(4, '0')}` });
      if (url.includes('/messages')) {
        const to = (JSON.parse(String(init?.body ?? '{}')) as { recipient?: { id?: string } }).recipient?.id;
        return json(200, { recipient_id: to ?? dmIgsid, message_id: `mid.${randomUUID()}` });
      }
      if (url.includes('/media')) return json(200, { data: [] });
      return json(404, { error: { message: 'unexpected', code: 100 } });
    });
  }
  const identities = async (externalId: string) => (await owner.query(
    'SELECT id, contact_id FROM contact_channel_identities WHERE account_id=$1 AND instagram_account_id=$2 AND external_id=$3',
    [accountA, igA, externalId])).rows as Array<{ id: string; contact_id: string }>;
  const dmOf = async (commentId: string) => (await owner.query(
    'SELECT dm_igsid FROM instagram_comment_events WHERE comment_id=$1', [commentId])).rows[0]?.dm_igsid as string | null;
  const tap = (sender: string, mid: string, runId: string) => deliver({ object: 'instagram', entry: [{ id: igUserA, time: Date.now(), messaging: [{
    sender: { id: sender }, recipient: { id: igUserA }, timestamp: Date.now() - 1000,
    message: { mid, text: 'Send it', quick_reply: { payload: `optin:${runId}:pr` } } }] }] });
  const conversationOfMessage = async (mid: string) => (await owner.query(
    'SELECT conversation_id FROM messages WHERE account_id=$1 AND message_id=$2', [accountA, mid])).rows[0]?.conversation_id as string | undefined;

  it('Unified Login, a new person: the comment contact takes the DM IGSID, so their tap lands in the run conversation', async () => {
    const commenter = next('7'), dm = next('6'), commentId = next('18');
    vi.stubGlobal('fetch', unifiedStub(dm));
    await deliver(comment(igUserA, { id: commentId, text: 'price', media: { id: next('17') }, from: { id: commenter } }));
    const event = (await eventOf(commentId))!;
    await runJob(accountA, (await jobPayload(event.id))!);
    const run = await runOf((await eventOf(commentId))!.flow_run_id!);
    expect(run).toMatchObject({ status: 'active', current_node_key: 'pr' });
    expect(await dmOf(commentId)).toBe(dm);
    // The identity the comment created now carries the IGSID: same contact, nothing under the comment id.
    expect(await identities(commenter)).toEqual([]);
    const [identity] = await identities(dm);
    expect(identity.contact_id).toBe(run.contact_id);
    expect((await owner.query('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [`igprofile:${identity.id}:${dm}`])).rows[0].n).toBe(1);
    // The opening-button tap arrives from the IGSID and is stored in the run's conversation.
    const mid = `mid-u1-${dm}`;
    await tap(dm, mid, run.id);
    expect(await conversationOfMessage(mid)).toBe(run.conversation_id);
  });

  it('Unified Login, a person who DMed first: the run moves to their conversation and the empty comment contact goes', async () => {
    const commenter = next('7'), dm = next('6');
    vi.stubGlobal('fetch', unifiedStub(dm));
    const hello = `mid-u2-${dm}`;
    await deliver({ object: 'instagram', entry: [{ id: igUserA, time: Date.now(), messaging: [{
      sender: { id: dm }, recipient: { id: igUserA }, timestamp: Date.now() - 5000, message: { mid: hello, text: 'hello' } }] }] });
    const dmConversation = (await conversationOfMessage(hello))!;
    const [known] = await identities(dm);

    const commentId = next('18');
    await deliver(comment(igUserA, { id: commentId, text: 'price', media: { id: next('17') }, from: { id: commenter } }));
    const event = (await eventOf(commentId))!;
    await runJob(accountA, (await jobPayload(event.id))!);
    const run = await runOf((await eventOf(commentId))!.flow_run_id!);
    expect(run).toMatchObject({ status: 'active', contact_id: known.contact_id, conversation_id: dmConversation });
    // The contact the comment created (under the comment id) is gone with its identity.
    expect(await identities(commenter)).toEqual([]);
    const mid = `mid-u2-tap-${dm}`;
    await tap(dm, mid, run.id);
    expect(await conversationOfMessage(mid)).toBe(dmConversation);

    // A later comment by the same person carries the IGSID from the start and never creates a contact.
    const later = next('18');
    await deliver(comment(igUserA, { id: later, text: 'price', media: { id: next('17') }, from: { id: commenter } }));
    expect(await dmOf(later)).toBe(dm);
    await runJob(accountA, (await jobPayload((await eventOf(later))!.id))!);
    expect(await identities(commenter)).toEqual([]);
  });

  it('Unified Login: a different workspace never joins the commenter', async () => {
    const commenter = next('7'), dm = next('6'), commentId = next('18');
    vi.stubGlobal('fetch', unifiedStub(dm));
    await deliver(comment(igUserA, { id: commentId, text: 'price', media: { id: next('17') }, from: { id: commenter } }));
    const event = (await eventOf(commentId))!;
    // B's worker scope cannot start A's comment or teach A's commenter an IGSID.
    expect(await withJobScope({ accountId: accountB, role: 'owner' }, () =>
      startCommentFlow({ accountId: accountB, eventId: event.id, flowId: flowA }))).toBe('unavailable');
    const { adoptCommenterIgsid } = await import('./process-webhook');
    expect(await withJobScope({ accountId: accountB, role: 'owner' }, () =>
      adoptCommenterIgsid({ accountId: accountB, instagramAccountId: igA, commenterId: commenter, igsid: dm, runId: null }))).toBe('none');
    expect(await dmOf(commentId)).toBeNull();
  });

  it("ignores the account's own comments", async () => {
    const commentId = next('18');
    await deliver(comment(igUserA, { id: commentId, text: 'price', media: { id: next('17') }, from: { id: igUserA } }));
    expect(await eventOf(commentId)).toBeUndefined();
  });

  it('keeps every comment flow inside its own workspace', async () => {
    const fetchMock = graphStub();
    vi.stubGlobal('fetch', fetchMock);
    const commentB = next('18');
    await deliver(comment(igUserB, { id: commentB, text: 'hello', media: { id: next('17') }, from: { id: next('7') } }));
    const eventB = (await eventOf(commentB))!;
    expect(eventB.account_id).toBe(accountB);
    // B's comment, its event and its flow are invisible to A's worker scope.
    expect(await withJobScope({ accountId: accountA, role: 'owner' }, () =>
      startCommentFlow({ accountId: accountA, eventId: eventB.id, flowId: flowB }))).toBe('unavailable');
    expect(await withJobScope({ accountId: accountA, role: 'owner' }, () =>
      runCommentFlowJob(accountA, { eventId: eventB.id, flows: [{ flowId: flowB, check: false }], fallbackRuleId: null }))).toBe('noop');
    // A's flow never answers B's comment: B's own job starts B's flow.
    expect((await jobPayload(eventB.id))!.flows).toEqual([{ flowId: flowB, check: false }]);
    await runJob(accountB, (await jobPayload(eventB.id))!);
    const run = await runOf((await eventOf(commentB))!.flow_run_id!);
    expect(run.flow_id).toBe(flowB);
    expect((await owner.query('SELECT count(*)::int AS n FROM flow_runs WHERE flow_id=$1 AND id=$2', [flowA, run.id])).rows[0].n).toBe(0);
    expect(igB).toBeTruthy();
  });

  // ------------------------------------------------------------ Backlog 254 (IG_COMMENT_SELLING_ENABLED)
  describe('the opening message in an open chat', () => {
    const scoped = <T>(work: () => Promise<T>) => withJobScope({ accountId: accountA, role: 'owner' }, work);
    const KEY = `account-${accountA}/1-sale.jpg`, PICTURE = `/api/media/object?${new URLSearchParams({ bucket: 'flow-media', key: KEY })}`;
    const OPENER = { text: 'Want the link?', alt_texts: ['Shall I send it?'], opt_in_label: 'Send it', next_node_key: 'wait', skip_when_open: true,
      opener: 'card', card: { title: 'Summer sale', subtitle: 'Today only', image_url: PICTURE } };
    /** Opener, a tag-like wait, two messages. `wait` false: straight to the first message. */
    const nodes = (wait: boolean) => [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
      { node_key: 'pr', node_type: 'ig_private_reply', config: { ...OPENER, next_node_key: wait ? 'wait' : 'link' } },
      { node_key: 'wait', node_type: 'smart_delay', config: { mode: 'duration', amount: 30, unit: 'minutes', next_node_key: 'link' } },
      { node_key: 'link', node_type: 'send_message', config: { text: 'https://shop.example/x', next_node_key: 'done' } },
      { node_key: 'done', node_type: 'end', config: {} }];
    const say = (commenter: string, text = 'hi') => deliver({ object: 'instagram', entry: [{ id: igUserA, time: Date.now(), messaging: [{
      sender: { id: commenter }, recipient: { id: igUserA }, timestamp: Date.now() - 1000, message: { mid: `mid-${next('9')}`, text } }] }] });
    const closeWindow = (conversationId: string) => owner.query("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id=$1 AND sender_type='customer'", [conversationId]);
    const flows: string[] = [];
    /** Delivers a comment that starts a flow of its own and runs its job. */
    const start = async (wait: boolean, open: boolean, list: unknown[] = nodes(wait)) => {
      const word = `skip${next('')}`;
      flows.push(await addFlow(accountA, ownerA, { post_scope: 'any', include_keywords: [word] }, list));
      const commenter = next('7'), commentId = next('18');
      if (open) await say(commenter);
      await deliver(comment(igUserA, { id: commentId, text: word, media: { id: next('17') }, from: { id: commenter } }));
      const payload = (await jobPayload((await eventOf(commentId))!.id))!;
      await runJob(accountA, payload);
      return { commenter, commentId, payload, run: await runOf((await eventOf(commentId))!.flow_run_id!) };
    };
    const timer = async (runId: string) => {
      const { transition_seq: seq } = await runOf(runId);
      return scoped(() => handleFlowTimer({ accountId: accountA, runId, nodeKey: 'wait', seq, kind: 'delay' }));
    };
    /** The same steps, with a Failed path on the message that leads to the end. */
    const withFailedPath = (wait: boolean) => nodes(wait).map((n) => (n.node_key === 'link' ? { ...n, config: { ...n.config, failure_next: 'done' } } : n));
    const tap = (run: { id: string; contact_id: string; conversation_id: string }) => scoped(() => dispatchInboundToFlows({ accountId: accountA, userId: ownerA,
      contactId: run.contact_id, conversationId: run.conversation_id, message: { kind: 'interactive_reply', reply_id: `optin:${run.id}:pr`, reply_title: 'Send it', meta_message_id: `mid-${next('9')}` }, isFirstInboundMessage: false }));
    /** Meta answers this for messages to a person (not for private replies), or for private replies. */
    const answer = (to: 'person' | 'comment', status: number, error: Record<string, unknown>) => {
      const ok = graphStub();
      fetchMock.mockImplementation(async (input, init) => {
        const recipient = (JSON.parse(String(init?.body ?? '{}')) as { recipient?: { id?: string; comment_id?: string } }).recipient;
        return recipient && (to === 'person' ? recipient.id : recipient.comment_id) ? json(status, { error }) : ok(input, init);
      });
    };
    const WINDOW_REFUSAL = { message: 'outside of allowed window', code: 10, error_subcode: 2534022 };
    const failedPath = async (runId: string) => (await owner.query("SELECT payload->>'to' AS next FROM flow_run_events WHERE flow_run_id=$1 AND event_type='error' AND payload->>'to' IS NOT NULL", [runId])).rows.map((r) => r.next);
    let fetchMock: ReturnType<typeof graphStub>;
    beforeEach(() => { vi.stubEnv('IG_COMMENT_SELLING_ENABLED', 'true'); fetchMock = graphStub(); vi.stubGlobal('fetch', fetchMock); });
    afterEach(async () => { between.run = null; await owner.query("UPDATE flows SET status='paused' WHERE id=ANY($1::uuid[])", [flows]); });
    const TEXT = (commentId: string, runId: string) => ({ recipient: { comment_id: commentId },
      message: { text: 'Want the link?', quick_replies: [{ content_type: 'text', title: 'Send it', payload: `optin:${runId}:pr` }] } });
    const LINK = (commenter: string) => ({ recipient: { id: commenter }, message: { text: 'https://shop.example/x' } });

    it('open: the content goes at once and once, and the comment needs no private reply', async () => {
      const { commenter, commentId, payload, run } = await start(false, true);
      expect(calls(fetchMock, '/messages')).toEqual([LINK(commenter)]);
      expect(run).toMatchObject({ status: 'completed' });
      expect((await eventOf(commentId))!.status).toBe('open_chat');
      // The job again, and a rule's job for the same comment.
      await runJob(accountA, payload);
      await runJob(accountA, { eventId: (await eventOf(commentId))!.id });
      expect(calls(fetchMock, '/messages')).toHaveLength(1);
    });

    it('an opener that needs a recommended product nobody has: an open chat skips it as ever, else the flow ends (backlog 357)', async () => {
      const list = nodes(false).map((n) => (n.node_key === 'pr' ? { ...n, config: { ...n.config, text: 'See {{contact.productpick}}', alt_texts: [] } } : n));
      const open = await start(false, true, list);
      expect(calls(fetchMock, '/messages')).toEqual([LINK(open.commenter)]);
      const closed = await start(false, false, list);
      expect(calls(fetchMock, '/messages')).toHaveLength(1);
      expect(closed.run).toMatchObject({ status: 'completed', end_reason: 'no_recommended_product' });
    });

    it('not open, or switched off: the opener goes as one private reply, always as text', async () => {
      const closed = await start(false, false);
      expect(calls(fetchMock, '/messages')).toEqual([TEXT(closed.commentId, closed.run.id)]);
      vi.stubEnv('IG_COMMENT_SELLING_ENABLED', '');
      const off = await start(false, true);
      expect(calls(fetchMock, '/messages').slice(1)).toEqual([TEXT(off.commentId, off.run.id)]);
      expect(off.run).toMatchObject({ status: 'active', current_node_key: 'pr' });
    });

    it('the window closes before anything went out: the opener goes after all, once, and the tap continues at the message', async () => {
      const { commenter, commentId, run } = await start(true, true);
      expect(run).toMatchObject({ status: 'active' });
      expect(calls(fetchMock, '/messages')).toEqual([]);
      await closeWindow(run.conversation_id);
      expect(await timer(run.id)).toBe('fired');
      expect(calls(fetchMock, '/messages')).toEqual([TEXT(commentId, run.id)]);
      expect((await eventOf(commentId))!.status).toBe('sent');
      expect(await runOf(run.id)).toMatchObject({ status: 'active', current_node_key: 'pr' });
      await timer(run.id);
      expect(calls(fetchMock, '/messages')).toHaveLength(1);
      await say(commenter, 'yes');
      await tap(run);
      // Not the 30 minutes again: straight to the message that could not go.
      expect(calls(fetchMock, '/messages').slice(1)).toEqual([LINK(commenter)]);
      expect((await runOf(run.id)).status).toBe('completed');
    });

    it('a message of the run may have gone out: no way back to the opener', async () => {
      const { commentId, run } = await start(true, true);
      await owner.query(`INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')`, [accountA, `${accountA}:flow:${run.id}:other:1:0`]);
      await closeWindow(run.conversation_id);
      await timer(run.id);
      expect(calls(fetchMock, '/messages')).toEqual([]);
      expect(await runOf(run.id)).toMatchObject({ status: 'cancelled', end_reason: 'window_closed' });
      expect((await eventOf(commentId))!.status).toBe('open_chat');
    });

    it('a text an AI step only wrote is no message: the opener still goes', async () => {
      const { commentId, run } = await start(true, true);
      await owner.query(`INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'accepted')`, [accountA, `${accountA}:flow-ai:${run.id}:ai:1:generation`]);
      await closeWindow(run.conversation_id);
      await timer(run.id);
      expect(calls(fetchMock, '/messages')).toEqual([TEXT(commentId, run.id)]);
    });

    it('a Connect flow step comes later: the opener is not skipped', async () => {
      const list = nodes(false).map((n) => (n.node_key === 'link' ? { ...n, config: { ...n.config, next_node_key: 'go' } } : n));
      const { commentId, run } = await start(false, true, [...list, { node_key: 'go', node_type: 'connect_flow', config: { flow_id: flowA } }]);
      expect(calls(fetchMock, '/messages')).toEqual([TEXT(commentId, run.id)]);
      expect(run.vars.ig_opener_skipped).toBeUndefined();
    });

    it("the mark of another run is not this run's: its own Failed path is taken", async () => {
      vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
      const { run } = await start(true, true, withFailedPath(true));
      await owner.query(`UPDATE flow_runs SET vars=jsonb_set(vars,'{ig_opener_skipped}',$2::jsonb) WHERE id=$1`, [run.id, JSON.stringify({ run: randomUUID(), node: 'pr' })]);
      await closeWindow(run.conversation_id);
      await timer(run.id);
      expect(calls(fetchMock, '/messages')).toEqual([]);
      expect(await failedPath(run.id)).toEqual(['done']);
      expect((await runOf(run.id)).status).toBe('completed');
    });

    it('the automation is deleted afterwards: a run on recent comments still finds the comment answered', async () => {
      const { commenter, commentId, run } = await start(false, true);
      await owner.query('DELETE FROM flows WHERE id=$1', [run.flow_id]);
      expect(await eventOf(commentId)).toMatchObject({ status: 'open_chat', flow_run_id: null });
      expect(await scoped(() => recordCatchupComment({ accountId: accountA, instagramAccountId: igA },
        { commentId, mediaId: next('17'), fromIgsid: commenter, text: 'hi', parentCommentId: null }, { flowId: flowA, runId: randomUUID(), commentedAt: new Date() }))).toBe('exists');
    });

    it('a Live comment answered in the open chat is the one of its broadcast, also once its run is gone', async () => {
      const word = `live${next('')}`, commenter = next('7'), media = next('17');
      flows.push(await addFlow(accountA, ownerA, { include_keywords: [word] }, nodes(false), 'ig_live_comment'));
      const live = async () => {
        const id = next('18');
        await deliver({ object: 'instagram', entry: [{ id: igUserA, time: Date.now(), changes: [{ field: 'live_comments', value: { id, text: word, media: { id: media }, from: { id: commenter } } }] }] });
        return (await eventOf(id))!;
      };
      const first = await live();
      expect(first.status).toBe('queued');
      await owner.query("UPDATE instagram_comment_events SET private_reply_status='open_chat' WHERE id=$1", [first.id]);
      expect((await live()).status).toBe('no_rule');
    });

    const wholeRun = async (commentId: string) => (await owner.query('SELECT r.* FROM flow_runs r JOIN instagram_comment_events e ON e.flow_run_id=r.id WHERE e.account_id=$1 AND e.comment_id=$2', [accountA, commentId])).rows[0];
    it('two workers: one skips the opener while the other is about to send it, and the run goes on', async () => {
      // The other worker saw the window open and marked the run; now it moves the comment (moveEvent) and goes on.
      let next: string | null | undefined;
      between.run = async (key) => {
        if (!key.startsWith('ig_private_reply:')) return;
        const other = await wholeRun(key.slice('ig_private_reply:'.length));
        next = await scoped(() => skipOpener(databaseAdmin(), { ...other, vars: { ...other.vars, [OPENER_VAR]: { run: other.id, node: 'pr' } } },
          { node_key: 'pr', node_type: 'ig_private_reply', config: { ...OPENER, next_node_key: 'link' } } as never));
      };
      const { commentId, run } = await start(false, false);
      expect(calls(fetchMock, '/messages')).toEqual([]);
      expect(run).toMatchObject({ status: 'active', end_reason: null });
      expect(next).toBe('link');
      expect(await intent(accountA, `ig_private_reply:${commentId}`)).toBe('failed');
      expect((await eventOf(commentId))!.status).toBe('open_chat');
    });

    it('two workers: the opener went out first, so the other can no longer answer the comment in the open chat', async () => {
      const { commentId, run } = await start(false, false);
      expect(calls(fetchMock, '/messages')).toEqual([TEXT(commentId, run.id)]);
      const event = (await eventOf(commentId))!;
      await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued' WHERE id=$1", [event.id]);
      expect(await scoped(async () => moveEvent(await wholeRun(commentId), event.id, 'open_chat'))).toBe(false);
      expect((await eventOf(commentId))!.status).toBe('queued');
    });

    it('the opener after all with an unclear result: never again, and the tap continues', async () => {
      const { commenter, commentId, run } = await start(true, true);
      await closeWindow(run.conversation_id);
      answer('comment', 500, { message: 'x', code: 2 });
      await timer(run.id);
      expect(calls(fetchMock, '/messages')).toEqual([TEXT(commentId, run.id)]);
      expect((await eventOf(commentId))!.status).toBe('unknown');
      await timer(run.id);
      expect(calls(fetchMock, '/messages')).toHaveLength(1);
      await say(commenter, 'yes');
      await tap(run);
      expect(calls(fetchMock, '/messages').slice(1)).toEqual([LINK(commenter)]);
    });

    it('the opener after all gets no answer: its timeout does not bring it back', async () => {
      const list = nodes(true).map((n) => (n.node_key === 'pr' ? { ...n, config: { ...n.config, timeout_minutes: 60, after_timeout: 'link' } } : n));
      const { commentId, run } = await start(true, true, list);
      await closeWindow(run.conversation_id);
      await timer(run.id);
      expect(calls(fetchMock, '/messages')).toEqual([TEXT(commentId, run.id)]);
      const { transition_seq: seq } = await runOf(run.id);
      expect(await scoped(() => handleFlowTimer({ accountId: accountA, runId: run.id, nodeKey: 'pr', seq, kind: 'timeout' }))).toBe('fired');
      expect(calls(fetchMock, '/messages')).toHaveLength(1);
      expect(await runOf(run.id)).toMatchObject({ status: 'cancelled', end_reason: 'window_closed' });
    });

    it('Meta says the window is closed: the opener goes after all, before the Failed path; refused again after the tap, the Failed path is taken', async () => {
      vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
      answer('person', 400, WINDOW_REFUSAL);
      const { commenter, commentId, run } = await start(false, true, withFailedPath(false));
      expect(calls(fetchMock, '/messages')).toEqual([LINK(commenter), TEXT(commentId, run.id)]);
      expect(run).toMatchObject({ status: 'active', current_node_key: 'pr' });
      expect(await failedPath(run.id)).toEqual([]);
      await tap(run);
      expect(calls(fetchMock, '/messages').slice(2)).toEqual([LINK(commenter)]);
      expect(await failedPath(run.id)).toEqual(['done']);
      expect((await runOf(run.id)).status).toBe('completed');
    });

    it('started by a message, the opener is the picture card with the opening button, never skipped, and the tap continues', async () => {
      vi.stubEnv('DM_VARIATIONS_ENABLED', 'true');
      for (const [k, v] of Object.entries({ S3_ENDPOINT: 'https://files.example.test', S3_BUCKET: 'media', S3_ACCESS_KEY_ID: 'test-only', S3_SECRET_ACCESS_KEY: 'test-only', S3_FORCE_PATH_STYLE: 'true' })) vi.stubEnv(k, v);
      await owner.query("INSERT INTO media_objects(account_id,uploaded_by,object_key,bucket,content_type,byte_size) VALUES($1,$2,$3,'flow-media','image/jpeg',10)", [accountA, ownerA, KEY]);
      const word = `card${next('')}`, commenter = next('7');
      const flow = await addFlow(accountA, ownerA, { keywords: [word], match_type: 'contains' }, nodes(false), 'keyword');
      flows.push(flow);
      await say(commenter, word);
      const [chat] = (await owner.query(`SELECT c.id, c.contact_id FROM conversations c JOIN contact_channel_identities i ON i.account_id=c.account_id AND i.contact_id=c.contact_id
        WHERE c.account_id=$1 AND i.external_id=$2`, [accountA, commenter])).rows;
      const send = (message: Record<string, unknown>) => scoped(() => dispatchInboundToFlows({ accountId: accountA, userId: ownerA, contactId: chat.contact_id, conversationId: chat.id,
        message: { ...message, meta_message_id: `mid-${next('9')}` } as never, isFirstInboundMessage: false }));
      const { flow_run_id: runId } = await send({ kind: 'text', text: word });
      expect(calls(fetchMock, '/messages')).toEqual([{ recipient: { id: commenter }, message: { attachment: { type: 'template', payload: { template_type: 'generic', elements: [{
        title: 'Summer sale', subtitle: 'Today only', image_url: expect.stringMatching(/^https:\/\/files\.example\.test\/.*X-Amz-Signature=/), buttons: [{ type: 'postback', title: 'Send it', payload: `optin:${runId}:pr` }] }] } } } }]);
      // The message keeps our own address, and a card takes no turn of the wordings.
      expect((await owner.query("SELECT interactive_payload->'cards'->0->>'image_url' AS url FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [chat.id])).rows).toEqual([{ url: PICTURE }]);
      expect((await owner.query('SELECT count(*)::int AS n FROM flow_wording_cursors WHERE flow_id=$1', [flow])).rows[0].n).toBe(0);
      await send({ kind: 'interactive_reply', reply_id: `optin:${runId}:pr`, reply_title: 'Send it' });
      expect(calls(fetchMock, '/messages').slice(1)).toEqual([LINK(commenter)]);
    });
  });
});
