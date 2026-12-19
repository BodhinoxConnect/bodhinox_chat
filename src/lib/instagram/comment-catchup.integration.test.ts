// v2.4-a on a real PostgreSQL: "Run on recent comments". Meta is a stubbed fetch; everything else is real. Proves that
// the preview freezes the comment ids and the job sends exactly those through the live comment path (one event and
// one igpr job per comment, the comment's own time as commented_at, received_at the insertion time), DM only unless
// the public reply was ticked; that a comment the webhook stored while nothing took it is caught up exactly once; that
// two runs, or a run and the webhook, answer a comment once; that hidden comments and other accounts' posts are left
// alone; that catch-up DMs never jump the owner's DM queue; the durability edges (abandoned runs, expired
// previews, a changed flow, Meta throttling, the 7-day expiry, the switch off); tenancy, RLS, grants and the guard
// trigger; and the retention sweep.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { encrypt } from '@/lib/whatsapp/encryption';
import { asWorker } from './connection';
import { handleCommentCatchupJob, listCatchupRuns, previewCatchup, startCatchup } from './comment-catchup';
import { handlePrivateReplyJob, postCommentPublicReply, PRIVATE_REPLY_WINDOW_MS, respreadWaitingReplies } from './private-reply';
import { processInstagramWebhookJob, recordCatchupComment } from './process-webhook';
import { persistInstagramWebhook } from './webhook';

const webhook = vi.hoisted(() => ({ dispatch: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: webhook.dispatch }));

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID(), agentA = randomUUID();
const asA = { accountId: A, userId: userA, role: 'owner' as const };
const asB = { accountId: B, userId: userB, role: 'owner' as const };
const seed = String(Date.now()).slice(-9);
const igUserA = `61${seed}`, igUserA2 = `62${seed}`, igUserB = `63${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const HOUR = 3_600_000;
let db: pg.Client;
let igA = '', igA2 = '', igB = '', flowA = '', flowB = '', versionA = '';
let n = 0;
const receipts: string[] = [];
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** A post's comments as Graph lists them, keyed by media id; every call is recorded. */
interface GraphComment { id: string; text: string; timestamp: string; from: { id: string; username: string } | null; username?: string; hidden?: boolean;
  replies?: { data: { id: string; text: string; timestamp: string; from: { id: string; username: string }; username: string }[] } }
let posts = new Map<string, GraphComment[]>();
/** Who published a post (default: account A's first Instagram account); '999' is another account the token can read. */
let owners = new Map<string, string>();
let throttle = false;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  const media = /\/(\d+)\/comments\?/.exec(url)?.[1];
  if (media) {
    if (throttle) return json(400, { error: { message: 'too many calls', code: 4 } });
    return json(200, { data: (posts.get(media) ?? []).map((c) => ({ ...c, username: c.username ?? c.from?.username, hidden: c.hidden ?? false, like_count: 0 })) });
  }
  const owned = /\/(\d+)\?.*fields=id(?:%2C|,)owner/.exec(url)?.[1];
  if (owned) return json(200, { id: owned, owner: { id: owners.get(owned) ?? igUserA }, username: 'shop' });
  if (url.includes('/replies')) return json(200, { id: next('179') });
  if (url.includes('/messages')) {
    const to = (JSON.parse(String(init?.body ?? '{}')) as { recipient?: { id?: string } }).recipient?.id;
    return json(200, { ...(to ? { recipient_id: to } : {}), message_id: `mid.${randomUUID()}` });
  }
  if (url.includes('/media')) return json(200, { data: [] });
  return json(404, { error: { message: 'unexpected', code: 100 } });
});
const callsTo = (part: string) => fetchMock.mock.calls.filter((c) => String(c[0]).includes(part) && !/\/\d+\/comments\?/.test(String(c[0])));

const NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
  { node_key: 'pr', node_type: 'ig_private_reply', config: { text: 'Here is the price', next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];
async function addVersion(account: string, flow: string, user: string, trigger: Record<string, unknown>, version: number): Promise<string> {
  return (await db.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,$3,'ig_comment',$4,'start','{}'::jsonb,'instagram',$5,$6) RETURNING id::text AS id`,
  [account, flow, version, trigger, JSON.stringify(NODES), user])).rows[0].id as string;
}
async function addFlow(account: string, user: string, trigger: Record<string, unknown>): Promise<[string, string]> {
  const flow = (await db.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,'Catch-up flow','ig_comment',$3,'start','instagram') RETURNING id::text AS id`, [account, user, trigger])).rows[0].id as string;
  const version = await addVersion(account, flow, user, trigger, 1);
  await db.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
  return [flow, version];
}
const graphComment = (text: string, msAgo: number, from: string | null = next('7')): GraphComment =>
  ({ id: next('18'), text, timestamp: ago(msAgo), from: from ? { id: from, username: `fan${from.slice(-4)}` } : null });
const runRow = async (runId: string) => (await db.query('SELECT * FROM instagram_comment_catchup_runs WHERE id=$1', [runId])).rows[0];
const eventsOf = async (ids: string[]) => (await db.query(`SELECT id::text AS id, comment_id, received_at, commented_at, catchup_run_id::text AS run,
  private_reply_status AS status, public_reply_id, private_reply_wait_until FROM instagram_comment_events WHERE comment_id = ANY($1::text[])
  ORDER BY length(comment_id), comment_id`, [ids])).rows;
/** Live jobs (igpr:<event>) and catch-up jobs (igpr:<event>:catchup:<run>); not the reply job's own reschedules. */
const prJobs = async (eventIds: string[]) => (await db.query(`SELECT payload FROM jobs WHERE type='instagram.private_reply'
  AND EXISTS (SELECT 1 FROM unnest($1::text[]) e WHERE dedupe_key = 'igpr:' || e OR dedupe_key ~ ('^igpr:' || e || ':catchup:[0-9a-f-]{36}$'))`,
[eventIds])).rows.map((r) => r.payload as Record<string, unknown>);
const runJob = (runId: string, account = A) => handleCommentCatchupJob(account, { accountId: account, runId });
const replyJob = (payload: Record<string, unknown>) => withJobScope({ accountId: A, role: 'owner' }, () => handlePrivateReplyJob(A, payload));
/** Ends every active run of igA, so each test starts with the account free. */
const freeAccount = () => db.query(`UPDATE instagram_comment_catchup_runs SET status='cancelled' WHERE instagram_account_id=ANY($1::uuid[])
  AND status IN ('queued','running')`, [[igA, igA2, igB]]);
async function deliver(commentId: string, mediaId: string, fromId: string, text: string, igUser = igUserA): Promise<void> {
  const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now(), changes: [{ field: 'comments',
    value: { id: commentId, text, from: { id: fromId, username: 'fan' }, media: { id: mediaId } } }] }] };
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
/** Six comments on a fresh post: 2 matching and new, 1 already recorded, 1 the account's own, 1 eight days old, 1 not matching. */
async function freshPost(): Promise<{ media: string; matching: GraphComment[]; recorded: GraphComment }> {
  const media = next('9');
  const c1 = graphComment('price?', 2 * HOUR), c2 = graphComment('what price', HOUR), recorded = graphComment('price pls', 3 * HOUR);
  const own = graphComment('price is in DM', 30 * 60_000, igUserA), old = graphComment('price', 8 * 24 * HOUR), other = graphComment('hello', HOUR);
  posts.set(media, [c2, own, c1, recorded, old, other]);
  await db.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,private_reply_status)
    VALUES($1,$2,$3,$4,$5,'sent')`, [A, igA, recorded.id, media, recorded.from!.id]);
  return { media, matching: [c1, c2], recorded };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram comment catch-up on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Catch-up test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB, agentA]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Catch-up A',$2),($3,'Catch-up B',$4)", [A, userA, B, userB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($1,$5,'agent')", [A, userA, B, userB, agentA]);
    const add = async (account: string, user: string, igUser: string) => (await db.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text AS id`,
      [account, igUser, encrypt('test-only-ig-token'), SCOPES, user])).rows[0].id as string;
    igA = await add(A, userA, igUserA);
    igA2 = await add(A, userA, igUserA2);
    igB = await add(B, userB, igUserB);
    [flowA, versionA] = await addFlow(A, userA, { instagram_account_id: igA, post_scope: 'any', include_keywords: ['price'], public_replies: ['Sent you a DM'] });
    [flowB] = await addFlow(B, userB, { instagram_account_id: igB, post_scope: 'any' });
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockClear();
    throttle = false;
    posts = new Map();
    owners = new Map();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await freeAccount();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      if (receipts.length) {
        await db.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
        await db.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      }
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB, agentA]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('previews, starts and sends exactly the frozen comments through the live path, DM only', async () => {
    const { media, matching } = await freshPost();
    const preview = await previewCatchup(asA, flowA, { media_ids: [media] });
    expect(preview).toMatchObject({ total: 2, publicReply: false, skipped: { window: 1, handled: 1, own: 1, notMatching: 1, overCap: 0 } });
    expect(preview.sample.map((s) => s.text)).toEqual(['what price', 'price?']);
    const row = await runRow(preview.runId);
    expect(row).toMatchObject({ status: 'preview', flow_id: flowA, flow_version_id: versionA, instagram_account_id: igA, media_ids: [media],
      comment_ids: matching.map((c) => c.id), requested_by: userA, public_reply: false });
    // Nothing recorded or queued by a preview, and no text kept.
    expect(await eventsOf(matching.map((c) => c.id))).toEqual([]);
    expect(JSON.stringify(row)).not.toContain('price');

    expect(await startCatchup(asA, flowA, preview.runId)).toEqual({ id: preview.runId, status: 'queued' });
    expect((await db.query('SELECT type, payload, status FROM jobs WHERE dedupe_key=$1', [`igcu:${preview.runId}`])).rows)
      .toEqual([{ type: 'instagram.comment_catchup', payload: { accountId: A, runId: preview.runId }, status: 'pending' }]);
    expect((await db.query('SELECT action, user_id::text AS user_id, metadata FROM audit_logs WHERE resource_id=$1', [preview.runId])).rows)
      .toEqual([{ action: 'instagram.comment_catchup_started', user_id: userA, metadata: { flow_id: flowA, comments: 2, posts: 1 } }]);

    const ranAt = Date.now();
    await runJob(preview.runId);
    const events = await eventsOf(matching.map((c) => c.id));
    expect(events.map((e) => [e.comment_id, e.run, e.status, new Date(e.commented_at).toISOString()]))
      .toEqual(matching.map((c) => [c.id, preview.runId, 'queued', c.timestamp]));
    // received_at stays the insertion time, so the owner's DM queue and analytics keep their order.
    for (const e of events) expect(new Date(e.received_at).getTime()).toBeGreaterThanOrEqual(ranAt - 5_000);
    const jobs = await prJobs(events.map((e) => e.id));
    expect(jobs).toHaveLength(2);
    for (const job of jobs) expect(job).toMatchObject({ flows: [{ flowId: flowA, check: false }], fallbackRuleId: null });
    expect(await runRow(preview.runId)).toMatchObject({ status: 'done', queued_count: 2, skipped_at_run: 0 });

    // The reply job sends one DM each and no public reply (the admin did not tick it).
    for (const job of jobs) await replyJob(job);
    expect(callsTo('/messages')).toHaveLength(2);
    expect(callsTo('/replies')).toHaveLength(0);
    expect((await eventsOf(matching.map((c) => c.id))).every((e) => e.public_reply_id === null)).toBe(true);
    const [listed] = await listCatchupRuns(asA, flowA);
    expect(listed).toMatchObject({ id: preview.runId, status: 'done', total: 2, queuedCount: 2, skippedAtRun: 0 });
    // A reply a person approved (AI comment replies) is theirs to send: the DM-only gate stops only automations.
    const scoped = (approved: boolean) => withJobScope({ accountId: A, role: 'owner' },
      () => postCommentPublicReply(A, events[0].id, 'Thanks for asking!', { sample: false, approved }));
    expect(await scoped(false)).toBe('capped_catchup');
    expect(await scoped(true)).toBe('posted');
    expect(callsTo('/replies')).toHaveLength(1);
    fetchMock.mockClear();

    // A second preview finds them answered.
    const again = await previewCatchup(asA, flowA, { media_ids: [media] });
    expect(again).toMatchObject({ total: 0, skipped: { handled: 3 } });
    await expect(startCatchup(asA, flowA, again.runId)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('posts the public reply only when the admin ticked it, never under a comment staff or the account already answered', async () => {
    const { media, matching } = await freshPost();
    const plain = graphComment('price now', 90 * 60_000);
    posts.get(media)!.push(plain);
    const preview = await previewCatchup(asA, flowA, { media_ids: [media], public_reply: true });
    expect(preview.total).toBe(3);
    // After the preview: the account replies to one in the Instagram app, staff to another on the Moderate page.
    const [ownAnswered, staffAnswered] = matching;
    ownAnswered.replies = { data: [{ id: next('18'), text: 'DM us', timestamp: ago(60_000), from: { id: igUserA, username: 'shop' }, username: 'shop' }] };
    await db.query(`INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,action,reply_text,status)
      VALUES($1,$2,$3,$4,'reply','Thanks','done')`, [A, igA, media, staffAnswered.id]);
    await startCatchup(asA, flowA, preview.runId);
    await runJob(preview.runId);
    expect((await runRow(preview.runId)).answered_comment_ids).toEqual([ownAnswered.id]);
    const events = await eventsOf([...matching, plain].map((c) => c.id));
    for (const job of await prJobs(events.map((e) => e.id))) await replyJob(job);
    // Every comment still gets its DM; only the unanswered one gets the public reply.
    expect(callsTo('/messages')).toHaveLength(3);
    expect(callsTo('/replies').map((c) => String(c[0]))).toEqual([expect.stringContaining(`/${plain.id}/replies`)]);
  });

  it('catches up a comment whose live job already settled it no_rule, and counts it', async () => {
    const media = next('9');
    const early = graphComment('price please', 2 * HOUR);
    posts.set(media, [early]);
    // The webhook stored it and queued its job, which found nothing to start (no_rule); the job row stays 'done'.
    const eventId = (await db.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,private_reply_status)
      VALUES($1,$2,$3,$4,$5,'no_rule') RETURNING id::text AS id`, [A, igA, early.id, media, early.from!.id])).rows[0].id as string;
    await db.query(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status) VALUES('instagram.private_reply',$1,$2,$3,'done')`,
      [A, { accountId: A, eventId, flows: [{ flowId: flowA, check: false }], fallbackRuleId: null }, `igpr:${eventId}`]);
    const preview = await previewCatchup(asA, flowA, { media_ids: [media] });
    expect(preview.total).toBe(1);
    await startCatchup(asA, flowA, preview.runId);
    await runJob(preview.runId);
    expect(await eventsOf([early.id])).toMatchObject([{ id: eventId, run: preview.runId, status: 'queued' }]);
    const queued = (await db.query("SELECT payload, status FROM jobs WHERE dedupe_key=$1", [`igpr:${eventId}:catchup:${preview.runId}`])).rows;
    expect(queued).toEqual([{ payload: expect.objectContaining({ eventId, flows: [{ flowId: flowA, check: false }] }), status: 'pending' }]);
    expect(await runRow(preview.runId)).toMatchObject({ status: 'done', queued_count: 1, skipped_at_run: 0 });
    await replyJob(queued[0].payload);
    expect(callsTo('/messages')).toHaveLength(1);
    expect((await eventsOf([early.id]))[0].status).toBe('sent');
  });

  it('answers each comment once: two jobs at once, the webhook after, and the webhook before the job', async () => {
    const { media, matching } = await freshPost();
    const preview = await previewCatchup(asA, flowA, { media_ids: [media] });
    await startCatchup(asA, flowA, preview.runId);
    await Promise.all([runJob(preview.runId), runJob(preview.runId)]);
    const events = await eventsOf(matching.map((c) => c.id));
    expect(events).toHaveLength(2);
    expect(await prJobs(events.map((e) => e.id))).toHaveLength(2);
    expect(await runRow(preview.runId)).toMatchObject({ status: 'done', queued_count: 2, skipped_at_run: 0 });
    // A late webhook for a caught-up comment queues nothing more.
    await deliver(matching[0].id, media, matching[0].from!.id, matching[0].text);
    expect(await eventsOf([matching[0].id])).toHaveLength(1);
    expect((await db.query("SELECT count(*)::int AS n FROM jobs WHERE type='instagram.private_reply' AND dedupe_key LIKE 'igpr:%' AND tenant_id=$1 AND payload->>'eventId' = $2",
      [A, events[0].id])).rows[0].n).toBe(1);

    // The webhook takes a comment between preview and job: the job skips it and says so.
    const late = await freshPost();
    const p2 = await previewCatchup(asA, flowA, { media_ids: [late.media] });
    await deliver(late.matching[0].id, late.media, late.matching[0].from!.id, late.matching[0].text);
    await startCatchup(asA, flowA, p2.runId);
    await runJob(p2.runId);
    const lateEvents = await eventsOf(late.matching.map((c) => c.id));
    expect(lateEvents.map((e) => e.run)).toEqual([null, p2.runId]);
    expect(await runRow(p2.runId)).toMatchObject({ queued_count: 1, skipped_at_run: 1 });
  });

  it('catches up a comment the webhook stored before the automation existed, exactly once, racing jobs and the webhook', async () => {
    const media = next('9');
    const early = graphComment('price please', 2 * HOUR);
    posts.set(media, [early]);
    // Delivered while the automation was paused: stored, nothing took it.
    await db.query("UPDATE flows SET status='paused' WHERE id=$1", [flowA]);
    try {
      await deliver(early.id, media, early.from!.id, early.text);
    } finally {
      await db.query("UPDATE flows SET status='active' WHERE id=$1", [flowA]);
    }
    const [stored] = await eventsOf([early.id]);
    expect(stored).toMatchObject({ status: 'no_rule', run: null });
    expect(await prJobs([stored.id])).toEqual([]);

    const preview = await previewCatchup(asA, flowA, { media_ids: [media] });
    expect(preview).toMatchObject({ total: 1, skipped: { handled: 0 } });
    await startCatchup(asA, flowA, preview.runId);
    // Two jobs and a second webhook delivery at once.
    await Promise.all([runJob(preview.runId), runJob(preview.runId), deliver(early.id, media, early.from!.id, early.text)]);
    const events = await eventsOf([early.id]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: stored.id, run: preview.runId, status: 'queued' });
    // The webhook's received_at is kept; the window counts from the comment's own time.
    expect(new Date(events[0].received_at).toISOString()).toBe(new Date(stored.received_at).toISOString());
    expect(new Date(events[0].commented_at).toISOString()).toBe(early.timestamp);
    const jobs = await prJobs([stored.id]);
    expect(jobs).toHaveLength(1);
    expect(await runRow(preview.runId)).toMatchObject({ status: 'done', queued_count: 1, skipped_at_run: 0 });
    for (const job of jobs) await replyJob(job);
    expect(callsTo('/messages')).toHaveLength(1);

    // Claimed once: a second run finds it handled, and recording it again changes nothing.
    expect(await previewCatchup(asA, flowA, { media_ids: [media] })).toMatchObject({ total: 0, skipped: { handled: 1 } });
    expect(await recordCatchupComment({ accountId: A, instagramAccountId: igA },
      { commentId: early.id, mediaId: media, fromIgsid: early.from!.id, text: early.text, parentCommentId: null },
      { flowId: flowA, runId: preview.runId, commentedAt: new Date(early.timestamp) })).toBe('exists');
    expect(await prJobs([stored.id])).toHaveLength(1);
    expect(callsTo('/messages')).toHaveLength(1);
  });

  it('leaves hidden comments alone and refuses a post of another account', async () => {
    const media = next('9');
    const hidden = { ...graphComment('price?', HOUR), hidden: true }, shown = graphComment('price!', HOUR);
    posts.set(media, [hidden, shown]);
    const preview = await previewCatchup(asA, flowA, { media_ids: [media] });
    expect(preview).toMatchObject({ total: 1, skipped: { notMatching: 1 } });
    // Hidden after the preview: the job skips it too.
    const run = await runRow(preview.runId);
    expect(run.comment_ids).toEqual([shown.id]);
    posts.set(media, [hidden, { ...shown, hidden: true }]);
    await startCatchup(asA, flowA, preview.runId);
    await runJob(preview.runId);
    expect(await eventsOf([hidden.id, shown.id])).toEqual([]);
    expect(await runRow(preview.runId)).toMatchObject({ status: 'done', queued_count: 0, skipped_at_run: 1 });

    const theirs = next('9');
    posts.set(theirs, [graphComment('price', HOUR)]);
    owners.set(theirs, '999');
    await expect(previewCatchup(asA, flowA, { media_ids: [theirs] })).rejects.toMatchObject({ code: 'invalid_request' });
    // A trigger with no account that names another connected account's post is refused on this account too.
    const [named] = await addFlow(A, userA, { post_scope: 'specific', media_ids: [theirs], include_keywords: ['price'] });
    try {
      await expect(previewCatchup(asA, named, { instagram_account_id: igA })).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(previewCatchup(asA, named, { instagram_account_id: igA, media_ids: [theirs] })).rejects.toMatchObject({ code: 'invalid_request' });
    } finally {
      await db.query("UPDATE flows SET status='paused' WHERE id=$1", [named]);
    }
    expect((await db.query('SELECT count(*)::int AS n FROM instagram_comment_catchup_runs WHERE $1 = ANY(media_ids)', [theirs])).rows[0].n).toBe(0);
  });

  it('never puts catch-up DMs ahead of live comments waiting for the owner\'s hourly limit', async () => {
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    const [flowC] = await addFlow(A, userA, { instagram_account_id: igA2, post_scope: 'any', include_keywords: ['price'] });
    await db.query('UPDATE instagram_accounts SET dm_hourly_limit=1 WHERE id=$1', [igA2]);
    try {
      // The hour is full: one DM went out ten minutes ago.
      await db.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,private_reply_status,private_reply_at)
        VALUES($1,$2,$3,$4,$5,'sent',now() - interval '10 minutes')`, [A, igA2, next('18'), next('9'), next('7')]);
      // A live comment waits for its slot.
      const liveMedia = next('9');
      const live = graphComment('price live', 60_000);
      await deliver(live.id, liveMedia, live.from!.id, live.text, igUserA2);
      const [liveEvent] = await eventsOf([live.id]);
      for (const job of await prJobs([liveEvent.id])) await replyJob(job);
      const [liveWaiting] = await eventsOf([live.id]);
      expect(liveWaiting).toMatchObject({ status: 'queued' });
      expect(liveWaiting.private_reply_wait_until).not.toBeNull();

      // Then a catch-up run on a two-day-old comment.
      const media = next('9');
      const old = graphComment('price old', 48 * HOUR);
      posts.set(media, [old]);
      owners.set(media, igUserA2);
      const preview = await previewCatchup(asA, flowC, { instagram_account_id: igA2, media_ids: [media] });
      await startCatchup(asA, flowC, preview.runId);
      await runJob(preview.runId);
      const [oldEvent] = await eventsOf([old.id]);
      for (const job of await prJobs([oldEvent.id])) await replyJob(job);
      expect(callsTo('/messages')).toHaveLength(0);

      // The owner raises the limit: the waiting DMs keep the order they were queued in, the live comment first.
      await asWorker(A, (tx) => respreadWaitingReplies(tx, A, igA2, 2));
      const [liveAfter, oldAfter] = [(await eventsOf([live.id]))[0], (await eventsOf([old.id]))[0]];
      expect(new Date(liveAfter.private_reply_wait_until).getTime()).toBeLessThan(new Date(oldAfter.private_reply_wait_until).getTime());
    } finally {
      await db.query('UPDATE instagram_accounts SET dm_hourly_limit=NULL WHERE id=$1', [igA2]);
      await db.query("UPDATE flows SET status='paused' WHERE id=$1", [flowC]);
    }
  });

  it('starts one run per account at a time, refuses old previews and settles abandoned runs', async () => {
    const { media } = await freshPost();
    const one = await previewCatchup(asA, flowA, { media_ids: [media] });
    const two = await previewCatchup(asA, flowA, { media_ids: [media] });
    const results = await Promise.allSettled([startCatchup(asA, flowA, one.runId), startCatchup(asA, flowA, two.runId)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'catchup_in_progress' } });

    // The queued run's job vanished (out of attempts): the next preview settles it, and nothing was sent by it.
    await db.query('DELETE FROM jobs WHERE dedupe_key = ANY($1::text[])', [[`igcu:${one.runId}`, `igcu:${two.runId}`]]);
    const third = await previewCatchup(asA, flowA, { media_ids: [media] });
    const settled = (await db.query("SELECT status, error_code FROM instagram_comment_catchup_runs WHERE id = ANY($1::uuid[]) AND status <> 'preview'",
      [[one.runId, two.runId]])).rows;
    expect(settled).toEqual([{ status: 'failed', error_code: 'outcome_unknown' }]);

    await db.query("UPDATE instagram_comment_catchup_runs SET created_at=now() - interval '16 minutes' WHERE id=$1", [third.runId]);
    await expect(startCatchup(asA, flowA, third.runId)).rejects.toMatchObject({ code: 'catchup_expired' });
  });

  it('cancels when the flow changed, fails on a Meta throttle and records nothing either way', async () => {
    const { media, matching } = await freshPost();
    const changed = await previewCatchup(asA, flowA, { media_ids: [media] });
    await startCatchup(asA, flowA, changed.runId);
    const v2 = await addVersion(A, flowA, userA, { instagram_account_id: igA, post_scope: 'any', include_keywords: ['price'] }, 2);
    await db.query('UPDATE flows SET published_version_id=$1 WHERE id=$2', [v2, flowA]);
    try {
      await runJob(changed.runId);
      expect(await runRow(changed.runId)).toMatchObject({ status: 'cancelled', error_code: 'flow_changed' });
    } finally {
      await db.query('UPDATE flows SET published_version_id=$1 WHERE id=$2', [versionA, flowA]);
    }
    const throttled = await previewCatchup(asA, flowA, { media_ids: [media] });
    await startCatchup(asA, flowA, throttled.runId);
    throttle = true;
    await runJob(throttled.runId);
    expect(await runRow(throttled.runId)).toMatchObject({ status: 'failed', error_code: 'rate_limited' });
    expect(await eventsOf(matching.map((c) => c.id))).toEqual([]);
    // A throttled preview is refused with the same code.
    await expect(previewCatchup(asA, flowA, { media_ids: [media] })).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('lets the existing reply job expire a comment past the 7 days, without a send', async () => {
    const runId = (await db.query(`INSERT INTO instagram_comment_catchup_runs(account_id,instagram_account_id,flow_id,flow_version_id,media_ids,comment_ids,status)
      VALUES($1,$2,$3,$4,ARRAY['91'],ARRAY['92'],'running') RETURNING id::text AS id`, [A, igA2, flowA, versionA])).rows[0].id as string;
    const old = next('18');
    // Recorded through catch-up on account igA (the run row only names it), dated 8 days back.
    const outcome = await recordCatchupComment({ accountId: A, instagramAccountId: igA },
      { commentId: old, mediaId: next('9'), fromIgsid: next('7'), text: 'price', parentCommentId: null },
      { flowId: flowA, runId, commentedAt: new Date(Date.now() - PRIVATE_REPLY_WINDOW_MS - 24 * HOUR) });
    expect(outcome).toBe('queued');
    const [event] = await eventsOf([old]);
    for (const job of await prJobs([event.id])) await replyJob(job);
    expect((await eventsOf([old]))[0].status).toBe('expired');
    expect(callsTo('/messages')).toHaveLength(0);
    // A comment the automation does not take leaves no row behind.
    const other = next('18');
    expect(await recordCatchupComment({ accountId: A, instagramAccountId: igA },
      { commentId: other, mediaId: next('9'), fromIgsid: next('7'), text: 'hello', parentCommentId: null },
      { flowId: flowA, runId, commentedAt: new Date() })).toBe('not_taken');
    expect(await eventsOf([other])).toEqual([]);
  });

  it('with the switch off, a queued run is cancelled and records nothing; live comments still queue', async () => {
    const { media, matching } = await freshPost();
    const preview = await previewCatchup(asA, flowA, { media_ids: [media] });
    await startCatchup(asA, flowA, preview.runId);
    vi.stubEnv('IG_COMMENT_CATCHUP_ENABLED', '');
    await runJob(preview.runId);
    expect(await runRow(preview.runId)).toMatchObject({ status: 'cancelled', error_code: 'disabled' });
    expect(await eventsOf(matching.map((c) => c.id))).toEqual([]);
    await expect(previewCatchup(asA, flowA, { media_ids: [media] })).rejects.toMatchObject({ code: 'instagram_not_enabled' });
    const live = next('18');
    await deliver(live, media, next('7'), 'price please');
    const [event] = await eventsOf([live]);
    expect(event).toMatchObject({ status: 'queued', run: null });
    expect(await prJobs([event.id])).toHaveLength(1);
  });

  it('keeps workspaces apart and lets each role do only its part', async () => {
    const { media } = await freshPost();
    const preview = await previewCatchup(asA, flowA, { media_ids: [media] });
    const rls = (await db.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='instagram_comment_catchup_runs'")).rows[0];
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    await expect(previewCatchup(asB, flowA, { media_ids: [media] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(startCatchup(asB, flowA, preview.runId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(startCatchup(asB, flowB, preview.runId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listCatchupRuns(asB, flowA)).rejects.toMatchObject({ code: 'not_found' });
    expect(await withTenant(asB, (tx) => tx.$queryRaw`SELECT id FROM instagram_comment_catchup_runs WHERE id=${preview.runId}::uuid`)).toEqual([]);
    await expect(previewCatchup({ ...asA, role: 'agent' }, flowA, { media_ids: [media] })).rejects.toMatchObject({ code: 'forbidden' });

    const asApp = (user: string, sql: string) => withTenant({ accountId: A, userId: user, role: user === agentA ? 'agent' : 'owner' }, (tx) => tx.$executeRawUnsafe(sql));
    const insert = (user: string, extra = '', extraValue = '') => `INSERT INTO instagram_comment_catchup_runs(account_id,instagram_account_id,flow_id,flow_version_id,media_ids,requested_by${extra})
      VALUES('${A}','${igA}','${flowA}','${versionA}',ARRAY['1'],'${user}'${extraValue})`;
    expect(await asApp(userA, insert(userA))).toBe(1);
    await expect(asApp(userA, insert(userB))).rejects.toThrow(/row-level security/);
    await expect(asApp(userA, insert(userA, ',status', ",'queued'"))).rejects.toThrow(/permission denied/);
    // An agent cannot preview.
    await expect(asApp(agentA, insert(agentA))).rejects.toThrow(/row-level security/);
    await expect(asApp(userA, `UPDATE instagram_comment_catchup_runs SET comment_ids=ARRAY['5'] WHERE id='${preview.runId}'`)).rejects.toThrow(/permission denied/);
    await expect(asApp(userA, `DELETE FROM instagram_comment_catchup_runs WHERE id='${preview.runId}'`)).rejects.toThrow(/permission denied/);
    // Once queued, the app role cannot move it again (the policy sees previews only).
    await startCatchup(asA, flowA, preview.runId);
    expect(await asApp(userA, `UPDATE instagram_comment_catchup_runs SET status='cancelled' WHERE id='${preview.runId}'`)).toBe(0);
    expect((await runRow(preview.runId)).status).toBe('queued');
    // The guard holds for the worker too: frozen ids never change, a finished run never moves.
    await expect(asWorker(A, (tx) => tx.$executeRawUnsafe(`UPDATE instagram_comment_catchup_runs SET comment_ids=ARRAY['5'] WHERE id='${preview.runId}'`)))
      .rejects.toThrow(/instagram_comment_catchup_fixed/);
    await runJob(preview.runId);
    await expect(asWorker(A, (tx) => tx.$executeRawUnsafe(`UPDATE instagram_comment_catchup_runs SET status='running' WHERE id='${preview.runId}'`)))
      .rejects.toThrow(/instagram_comment_catchup_status_transition|instagram_comment_catchup_finished/);
    // A comment event of workspace B cannot name A's run.
    const eventB = (await db.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id)
      VALUES($1,$2,$3,'1') RETURNING id`, [B, igB, next('18')])).rows[0].id as string;
    await expect(db.query('UPDATE instagram_comment_events SET catchup_run_id=$1 WHERE id=$2', [preview.runId, eventB])).rejects.toThrow(/foreign key/);
  });

  it('sweeps old previews and finished runs, never active ones, and keeps the comments', async () => {
    const add = async (ig: string, status: string, days: number) => (await db.query(`INSERT INTO instagram_comment_catchup_runs(account_id,instagram_account_id,flow_id,flow_version_id,
      media_ids,status,created_at) VALUES($1,$2,$3,$4,ARRAY['1'],$5,now() - make_interval(days => $6::int)) RETURNING id::text AS id`,
    [A, ig, flowA, versionA, status, days])).rows[0].id as string;
    const gone = [await add(igA, 'preview', 2), await add(igA, 'cancelled', 2), await add(igA, 'done', 91), await add(igA, 'failed', 91)];
    const kept = [await add(igA, 'preview', 0), await add(igA, 'done', 30), await add(igA, 'queued', 200), await add(igA2, 'running', 200)];
    const comment = next('18');
    await db.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,catchup_run_id,private_reply_status)
      VALUES($1,$2,$3,'1',$4,'sent')`, [A, igA, comment, gone[2]]);
    expect((await runDataRetentionSweep()).instagramCommentCatchupRuns).toBeGreaterThanOrEqual(4);
    const left = (await db.query('SELECT id::text AS id FROM instagram_comment_catchup_runs WHERE id = ANY($1::uuid[])', [[...gone, ...kept]])).rows.map((r) => r.id);
    expect(left.sort()).toEqual([...kept].sort());
    expect(await eventsOf([comment])).toMatchObject([{ comment_id: comment, run: null, status: 'sent' }]);
  });
});
