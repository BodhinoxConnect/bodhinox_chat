// v3.3-d on a real PostgreSQL with a fake Meta (a stubbed fetch): creating, changing and publishing Instagram posts. Proves above all
// that one attempt makes one publish call, whatever happened to its answer; that two workers, a change and a cancel meet in the row
// lock; that an unclear answer is settled from the container or shown to a person; and that nothing leaves its workspace or account.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { listCaptionCodeBindings, listFlowPosts, runCaptionCodePoll } from './caption-codes';
import { handleInstagramJob } from './jobs';
import { changePost, createPost, getPost, getPostFile, listPosts, listWaitingAutomations, postRange, type PostCreateInput, type PostView } from './posts';
import { processInstagramWebhookJob } from './process-webhook';
import { resolvePost, runPostsDue, runPostStep, scheduleInstagramPosts } from './scheduled-posts';
import { persistInstagramWebhook } from './webhook';

vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  privateObjectUrl: async (key: string) => `https://files.example.test/${key}?signature=secret`,
}));

// The moment between taking the send key and the call.
const hooks = vi.hoisted(() => ({ beforeSend: null as null | (() => Promise<void>) }));
vi.mock('@/lib/jobs/dispatch', async (original) => {
  const real = await original<typeof import('@/lib/jobs/dispatch')>();
  return { ...real, dispatchOnce: (accountId: string, key: string, send: () => Promise<unknown>) => real.dispatchOnce(accountId, key, async () => { await hooks.beforeSend?.(); return send(); }) };
});

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', IG_PUBLISHING_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const A = randomUUID(), B = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID(), userB = randomUUID();
const asOwner = { accountId: A, userId: owner, role: 'owner' as const };
const asAdmin = { accountId: A, userId: admin, role: 'admin' as const };
const asAgent = { accountId: A, userId: agent, role: 'agent' as const };
const asB = { accountId: B, userId: userB, role: 'owner' as const };
const seed = String(Date.now()).slice(-9);
const IG1 = `61${seed}`, IG2 = `62${seed}`, IGB = `63${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments', 'instagram_business_content_publish'];
const MINUTE = 60_000;
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
let db: pg.Client;
let ig1 = '', ig2 = '', igB = '';

// ---------------------------------------------------------------- the fake Meta
type State = 'IN_PROGRESS' | 'FINISHED' | 'PUBLISHED' | 'ERROR' | 'EXPIRED';
const meta = {
  n: 0,
  containers: new Map<string, State>(),
  /** What Instagram shows. */
  live: [] as { ig: string; id: string; caption: string | null; type: string }[],
  made: [] as { ig: string; token: string; body: Record<string, unknown> }[],
  publishes: [] as { ig: string; container: string; token: string }[],
  /** The answer to a publish call; 'lost' did publish but its answer never came. */
  publish: 'ok' as 'ok' | 'lost' | 'timeout' | 'server_error' | 'refused' | 'token',
  newContainer: 'FINISHED' as State,
  createFails: null as null | { status: number; code: number },
  limit: { used: 1, total: 50 },
  /** The state of a container cannot be read. */
  blind: false,
  onPublish: null as null | (() => Promise<void>),
  onCreate: null as null | (() => Promise<void>),
  /** Before the state of a container is answered. */
  onRead: null as null | (() => Promise<void>),
  refusedWith: [400, 100] as [number, number],
  /** Meta no longer knows any container. */
  forgotten: null as null | number,
  /** The list of an account's posts cannot be read. */
  listDown: false,
  comments: [] as { media: string; text: unknown; token: string }[],
  /** The answer to our own comment (v3.3-e). */
  comment: 'ok' as 'ok' | 'timeout' | 'server_error' | 'try_later' | 'refused' | 'throttled' | 'token',
  onComment: null as null | (() => Promise<void>),
};
const nextId = () => `17${seed}${String(++meta.n).padStart(5, '0')}`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (status: number, code: number) => json(status, { error: { message: 'secret text of Meta', code } });
const TYPES: Record<string, string> = { REELS: 'VIDEO', CAROUSEL: 'CAROUSEL_ALBUM', STORIES: 'IMAGE' };
const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.split('/').slice(2);
  const token = new Headers(init?.headers).get('authorization') ?? '';
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
  if (init?.method === 'POST' && path[1] === 'media') {
    await meta.onCreate?.();
    if (meta.createFails) return refusal(meta.createFails.status, meta.createFails.code);
    const id = nextId();
    meta.made.push({ ig: path[0], token, body });
    meta.containers.set(id, meta.newContainer);
    bodies.set(id, body);
    return json(200, { id });
  }
  if (init?.method === 'POST' && path[1] === 'media_publish') {
    const container = String(body.creation_id);
    meta.publishes.push({ ig: path[0], container, token });
    await meta.onPublish?.();
    if (meta.publish === 'refused') return refusal(...meta.refusedWith);
    if (meta.publish === 'token') return refusal(400, 190);
    if (meta.publish === 'server_error') return refusal(500, 2);
    if (meta.publish === 'timeout') throw new DOMException('timed out', 'TimeoutError');
    const id = nextId();
    meta.containers.set(container, 'PUBLISHED');
    const made = bodies.get(container) ?? {};
    meta.live.push({ ig: path[0], id, caption: (made.caption as string) ?? null, type: TYPES[String(made.media_type)] ?? 'IMAGE' });
    if (meta.publish === 'lost') throw new DOMException('timed out', 'TimeoutError');
    return json(200, { id });
  }
  if (init?.method === 'POST' && path[1] === 'comments') {
    meta.comments.push({ media: path[0], text: body.message, token });
    await meta.onComment?.();
    if (meta.comment === 'timeout') throw new DOMException('timed out', 'TimeoutError');
    const error = { server_error: [500, 2], try_later: [400, -1], refused: [400, 100], throttled: [400, 4], token: [400, 190] }[meta.comment as string];
    return error ? refusal(error[0], error[1]) : json(200, { id: nextId() });
  }
  if (path[1] === 'content_publishing_limit') return json(200, { data: [{ quota_usage: meta.limit.used, config: { quota_total: meta.limit.total } }] });
  if (path[1] === 'media' && meta.listDown) return refusal(500, 2);
  if (path[1] === 'media' || path[1] === 'stories')
    return json(200, { data: meta.live.filter((m) => m.ig === path[0]).map((m) => ({ id: m.id, caption: m.caption ?? undefined, media_type: m.type, permalink: `https://www.instagram.com/p/${m.id}/`, timestamp: new Date().toISOString() })) });
  if (meta.containers.has(path[0])) await meta.onRead?.();
  if (meta.forgotten && meta.containers.has(path[0])) return refusal(400, meta.forgotten);
  if (meta.containers.has(path[0])) return meta.blind ? refusal(500, 2) : json(200, { id: path[0], status_code: meta.containers.get(path[0]), status: 'x' });
  if (meta.live.some((m) => m.id === path[0])) return json(200, { id: path[0], permalink: `https://www.instagram.com/p/${path[0]}/`, timestamp: new Date().toISOString() });
  return refusal(400, 100);
});
const bodies = new Map<string, Record<string, unknown>>();

// ---------------------------------------------------------------- helpers
async function file(actor = asOwner, kind: 'picture' | 'video' = 'picture', size: [number, number] = [1080, 1080]): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO instagram_scheduled_post_media(id,account_id,uploaded_by,media_kind,object_key,content_type,byte_size,width,height)
    VALUES($1::uuid,$2::uuid,$3,$4,'account-' || $2::uuid || '/posts/' || $1::uuid,$5,100,$6,$7)`,
  [id, actor.accountId, actor.userId, kind, kind === 'picture' ? 'image/jpeg' : 'video/mp4', kind === 'picture' ? size[0] : null, kind === 'picture' ? size[1] : null]);
  return id;
}
const picture = async (more: Partial<PostCreateInput> = {}): Promise<PostView> => createPost(asAdmin, {
  instagram_account_id: ig1, kind: 'picture', caption: `Hello ${randomUUID()}`, files: [{ id: await file() }], mode: 'now', ...more } as PostCreateInput);
const row = async (id: string) => (await db.query('SELECT * FROM instagram_scheduled_posts WHERE id=$1', [id])).rows[0];
const intents = async (id: string) => (await db.query('SELECT id::text AS id, status, idempotency_key AS key FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2 ORDER BY created_at', [A, `${A}:ig-post:${id}:%`])).rows;
/** The next step, as if a minute had passed since the last one. */
async function step(id: string): Promise<void> {
  await db.query('UPDATE instagram_scheduled_posts SET claimed_at=NULL WHERE id=$1', [id]);
  await runPostStep(A, { postId: id });
}
/** Moves times into the past, around the guard of the table. */
async function age(id: string, column: 'scheduled_at' | 'publish_started_at' | 'container_created_at', ms: number): Promise<void> {
  await db.query('BEGIN');
  await db.query("SET LOCAL session_replication_role='replica'");
  await db.query(`UPDATE instagram_scheduled_posts SET ${column}=now() - make_interval(secs => $2) WHERE id=$1`, [id, ms / 1000]);
  await db.query('COMMIT');
}
const alerts = async (id: string) => (await db.query("SELECT user_id::text AS user_id, title, body FROM notifications WHERE type='instagram_post_failed' AND link=$1 ORDER BY user_id", [`/instagram/posts?post=${id}`])).rows;
const code = async (run: Promise<unknown>) => run.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram posts on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Post test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, admin, agent, userB]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Posts A',$2),($3,'Posts B',$4)", [A, owner, B, userB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner')", [A, owner, admin, agent, B, userB]);
    const add = async (account: string, user: string, igUser: string, name: string) => (await db.query(
      'INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text AS id',
      [account, igUser, name, encrypt(`token-${name}`), SCOPES, user])).rows[0].id as string;
    ig1 = await add(A, owner, IG1, 'shop');
    ig2 = await add(A, owner, IG2, 'studio');
    igB = await add(B, userB, IGB, 'other');
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    Object.assign(meta, { containers: new Map(), live: [], made: [], publishes: [], publish: 'ok', newContainer: 'FINISHED', createFails: null, limit: { used: 1, total: 50 }, blind: false, listDown: false, onPublish: null, onCreate: null, onRead: null, refusedWith: [400, 100], forgotten: null, comments: [], comment: 'ok', onComment: null });
    hooks.beforeSend = null;
    bodies.clear();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await db.query("UPDATE instagram_accounts SET status='active', scopes=$2 WHERE account_id=ANY($1::uuid[])", [[A, B], SCOPES]);
    await db.query("DELETE FROM instagram_scheduled_posts WHERE account_id=ANY($1::uuid[])", [[A, B]]);
    await db.query("DELETE FROM outbound_intents WHERE account_id=$1", [A]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, admin, agent, userB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('publishing', () => {
    it('publishes a picture once, with its own account and token, and stores id, link and time', async () => {
      const post = await picture({ instagram_account_id: ig2 });
      expect(post).toMatchObject({ status: 'scheduled', version: 1, accountUsername: 'studio', createdBy: { id: admin } });
      await step(post.id);
      await step(post.id);
      expect(meta.publishes).toEqual([{ ig: IG2, container: expect.any(String), token: 'Bearer token-studio' }]);
      expect(meta.made[0]).toMatchObject({ ig: IG2, token: 'Bearer token-studio', body: { caption: post.caption } });
      expect(await getPost(asAgent, post.id)).toMatchObject({ status: 'published', permalink: `https://www.instagram.com/p/${meta.live[0].id}/`, reasonCode: null });
      expect(await row(post.id)).toMatchObject({ media_id: meta.live[0].id, publish_attempt: 1 });
      expect(await intents(post.id)).toMatchObject([{ status: 'accepted', key: `${A}:ig-post:${post.id}:1` }]);
      expect(await alerts(post.id)).toEqual([]);
    });

    it('makes a carousel from its items in order and waits for its video', async () => {
      const first = await file(), film = await file(asOwner, 'video');
      const post = await createPost(asOwner, { instagram_account_id: ig1, kind: 'carousel', files: [{ id: first, alt_text: 'A cup' }, { id: film }], mode: 'now' });
      meta.newContainer = 'IN_PROGRESS';
      await step(post.id);
      expect(meta.made).toHaveLength(2);
      expect(meta.publishes).toEqual([]);
      const items = [...meta.containers.keys()];
      for (const id of items) meta.containers.set(id, 'FINISHED');
      meta.newContainer = 'FINISHED';
      await step(post.id);
      // The items were not made again.
      expect(meta.made).toHaveLength(3);
      expect(meta.made[0].body).toMatchObject({ is_carousel_item: true, alt_text: 'A cup' });
      expect(meta.made[2].body).toMatchObject({ media_type: 'CAROUSEL', children: items.join(',') });
      expect(meta.publishes).toHaveLength(1);
    });

    it('prepares 15 minutes before the time and publishes at the time, not earlier', async () => {
      const later = await picture({ mode: 'schedule', scheduled_at: inMs(20 * MINUTE) });
      const soon = await picture({ mode: 'schedule', scheduled_at: inMs(10 * MINUTE) });
      expect(await runPostsDue(A)).toBe(1);
      const jobs = await db.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='instagram.post_step' AND payload->>'postId' = ANY($2)", [A, [later.id, soon.id]]);
      expect(jobs.rows).toEqual([{ payload: { postId: soon.id } }]);
      await step(soon.id);
      expect((await row(soon.id)).status).toBe('preparing');
      expect((await getPost(asOwner, soon.id)).status).toBe('preparing');
      expect(meta.publishes).toEqual([]);
      // A second step within the minute asks nothing.
      const calls = fetchMock.mock.calls.length;
      await runPostStep(A, { postId: soon.id });
      expect(fetchMock.mock.calls.length).toBe(calls);
      await age(soon.id, 'scheduled_at', 1000);
      await step(soon.id);
      expect((await row(soon.id)).status).toBe('published');
      expect(meta.made).toHaveLength(1);
    });

    it('lets two workers on one post publish once', async () => {
      const post = await picture();
      await Promise.all([runPostStep(A, { postId: post.id }), runPostStep(A, { postId: post.id })]);
      expect(meta.publishes).toHaveLength(1);
      // And when both pass the first claim, because one started a minute earlier and is slow.
      const second = await picture();
      meta.onCreate = async () => { meta.onCreate = null; await step(second.id); };
      await step(second.id);
      expect(meta.publishes).toHaveLength(2);
      expect(await row(second.id)).toMatchObject({ status: 'published', publish_attempt: 1 });
    });
  });

  describe('an unclear publish', () => {
    it.each(['lost', 'timeout', 'server_error'] as const)('is never sent again (%s)', async (publish) => {
      const post = await picture();
      meta.publish = publish;
      await step(post.id);
      for (let i = 0; i < 4; i++) await step(post.id);
      expect(meta.publishes).toHaveLength(1);
      if (publish === 'lost') {
        // The container says PUBLISHED; the post is found by its caption.
        expect(await row(post.id)).toMatchObject({ status: 'published', media_id: meta.live[0].id });
        expect((await intents(post.id))[0].status).toBe('accepted');
        return;
      }
      expect(await row(post.id)).toMatchObject({ status: 'publishing' });
      await age(post.id, 'publish_started_at', 6 * MINUTE);
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'needs_look', reason_code: 'outcome_unknown' });
      const told = await alerts(post.id);
      expect(told.map((a) => a.user_id)).toEqual([owner, admin].sort());
      expect(JSON.stringify(told)).not.toContain('secret');
      await step(post.id);
      expect(meta.publishes).toHaveLength(1);
    });

    it('keeps the id unknown when more than one post fits, and never takes the id of another post of ours', async () => {
      const post = await picture({ caption: 'same words' });
      meta.publish = 'lost';
      meta.live.push({ ig: IG1, id: nextId(), caption: 'same words', type: 'IMAGE' });
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'published', media_id: null, permalink: null });
      expect((await row(post.id)).published_at).not.toBeNull();
    });

    it('settles a send whose worker died: from the record, by the first send, or not at all', async () => {
      // Died after "publishing" was stored, before the call: the same attempt is sent, once.
      const post = await picture();
      meta.onPublish = async () => { throw new Error('killed'); };
      meta.publish = 'timeout';
      const start = async (id: string) => {
        await db.query("UPDATE instagram_scheduled_posts SET status='preparing', container_id=$2, container_created_at=now() WHERE id=$1", [id, [...meta.containers.keys()][0] ?? '1']);
        await db.query("UPDATE instagram_scheduled_posts SET status='publishing', publish_attempt=publish_attempt+1, publish_started_at=now() WHERE id=$1", [id]);
      };
      meta.containers.set('1', 'FINISHED');
      await start(post.id);
      meta.onPublish = null; meta.publish = 'ok';
      await step(post.id);
      expect(meta.publishes).toHaveLength(1);
      expect((await row(post.id)).status).toBe('published');
      // Found much later: not sent, and the key is taken so that worker cannot wake up and send.
      const late = await picture();
      await start(late.id);
      await age(late.id, 'publish_started_at', 6 * MINUTE);
      await step(late.id);
      expect(await row(late.id)).toMatchObject({ status: 'needs_look', reason_code: 'missed_time' });
      expect((await intents(late.id))[0].status).toBe('failed');
      expect(meta.publishes).toHaveLength(1);
    });

    it('reads the container before a refusal counts as failed', async () => {
      const refused = await picture();
      meta.publish = 'refused';
      await step(refused.id);
      expect(await row(refused.id)).toMatchObject({ status: 'publishing', reason_code: 'meta_rejected' });
      expect(await alerts(refused.id)).toEqual([]);
      await step(refused.id);
      expect(await row(refused.id)).toMatchObject({ status: 'failed', reason_code: 'meta_rejected' });
      expect(await alerts(refused.id)).toHaveLength(2);
      const fine = await picture();
      meta.onPublish = async () => { meta.containers.set([...meta.containers.keys()].at(-1)!, 'PUBLISHED'); };
      await step(fine.id);
      expect((await row(fine.id)).status).toBe('published');
      // Refused because of the token, and the container cannot be read now: asked again, then shown.
      const blind = await picture();
      meta.onPublish = async () => { meta.blind = true; };
      meta.publish = 'token';
      await step(blind.id);
      expect((await row(blind.id)).status).toBe('publishing');
      await age(blind.id, 'publish_started_at', 6 * MINUTE);
      await step(blind.id);
      expect(await row(blind.id)).toMatchObject({ status: 'needs_look', reason_code: 'outcome_unknown' });
      expect(meta.publishes).toHaveLength(3);
    });

    it.each([[400, -1], [400, -2], [400, 4], [400, 24], [400, 9007], [403, 10], [400, 100]])('that Meta answered with an error (%i, code %i) but published is found, not called failed', async (status, metaCode) => {
      const post = await picture();
      meta.publish = 'refused';
      meta.refusedWith = [status, metaCode];
      await step(post.id);
      expect((await row(post.id)).status).toBe('publishing');
      meta.containers.set(meta.publishes[0].container, 'PUBLISHED');
      await step(post.id);
      expect((await row(post.id)).status).toBe('published');
      expect(await alerts(post.id)).toEqual([]);
      expect(meta.publishes).toHaveLength(1);
    });

    it('stays unclear for 5 minutes after an error of Meta itself, and when the worker died before it kept the answer', async () => {
      const post = await picture(), died = await picture();
      meta.publish = 'refused';
      await step(died.id);
      await db.query('UPDATE instagram_scheduled_posts SET reason_code=NULL WHERE id=$1', [died.id]);
      meta.refusedWith = [400, -1];
      await step(post.id);
      for (const { id } of [post, died]) {
        await step(id);
        expect((await row(id)).status).toBe('publishing');
        await age(id, 'publish_started_at', 6 * MINUTE);
        await step(id);
        expect(await row(id)).toMatchObject({ status: 'needs_look', reason_code: 'outcome_unknown' });
      }
      expect(meta.publishes).toHaveLength(2);
    });

    it('keeps the post for another try when it was refused for the account, not for the post', async () => {
      const post = await picture();
      meta.publish = 'refused';
      meta.refusedWith = [400, 9];
      await step(post.id);
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'needs_look', reason_code: 'limit_reached' });
    });

    it('does not make a call that was held up for more than a minute after its key was taken', async () => {
      const post = await picture();
      hooks.beforeSend = async () => { const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 2 * MINUTE); };
      await step(post.id);
      expect(meta.publishes).toEqual([]);
      expect(await row(post.id)).toMatchObject({ status: 'needs_look', reason_code: 'meta_unreachable' });
    });

    it('is still settled after the switch is turned off half way, while nothing new is published', async () => {
      const post = await picture(), waiting = await picture();
      meta.publish = 'timeout';
      await step(post.id);
      vi.stubEnv('IG_PUBLISHING_ENABLED', '');
      await db.query('UPDATE instagram_scheduled_posts SET claimed_at=NULL WHERE account_id=$1', [A]);
      expect(await runPostsDue(A)).toBe(1);
      meta.containers.set(meta.publishes[0].container, 'PUBLISHED');
      await step(post.id);
      await step(waiting.id);
      expect((await row(post.id)).status).toBe('published');
      expect((await row(waiting.id)).status).toBe('scheduled');
      expect(meta.publishes).toHaveLength(1);
      // Waiting posts can still be stopped.
      expect((await changePost(asAdmin, waiting.id, { version: 1, status: 'cancelled' })).status).toBe('cancelled');
      expect(await listPosts(asAgent, { instagramAccountId: null, statuses: [], page: 0 })).toMatchObject({ publishingEnabled: false, total: 2 });
    });
  });

  describe('limited to some workspaces (IG_PUBLISHING_ACCOUNTS)', () => {
    const only = (...ids: string[]) => { vi.stubEnv('IG_PUBLISHING_ACCOUNTS', ids.join(',')); };
    const pictureOfB = async () => createPost(asB, { instagram_account_id: igB, kind: 'picture', files: [{ id: await file(asB) }], mode: 'now' });
    let slot = Date.now();
    /** One worker tick: the workspaces that got a job, the first first. */
    async function tick(): Promise<string[]> {
      slot += MINUTE;
      await scheduleInstagramPosts(slot);
      return (await db.query("SELECT tenant_id::text AS id FROM jobs WHERE type='instagram.posts_due' AND dedupe_key = ANY($1::text[]) ORDER BY run_at, id",
        [[A, B].map((id) => `ig-posts:${id}:${Math.floor(slot / 30_000)}`)])).rows.map((r) => r.id as string);
    }
    const ready = () => db.query('UPDATE instagram_scheduled_posts SET claimed_at=NULL WHERE account_id=ANY($1::uuid[])', [[A, B]]);

    it('publishes for the listed workspace only; the other one can still see and cancel', async () => {
      const a = await picture(), b = await pictureOfB();
      only(B);
      expect(await runPostsDue(A)).toBe(0);
      expect(await runPostsDue(B)).toBe(1);
      await step(a.id);
      await runPostStep(B, { postId: b.id });
      expect(meta.publishes.map((p) => p.ig)).toEqual([IGB]);
      expect(await row(a.id)).toMatchObject({ status: 'scheduled', container_id: null });
      expect(await listPosts(asAgent, { instagramAccountId: null, statuses: [], page: 0 })).toMatchObject({ publishingEnabled: false, total: 1 });
      expect(await listPosts(asB, { instagramAccountId: null, statuses: [], page: 0 })).toMatchObject({ publishingEnabled: true, total: 1 });
      expect(await code(picture())).toBe('publishing_off');
      expect(await code(changePost(asAdmin, a.id, { version: 1, caption: 'New' }))).toBe('instagram_not_enabled');
      expect((await changePost(asAdmin, a.id, { version: 1, status: 'cancelled' })).status).toBe('cancelled');
    });

    it('allows nobody when the list has no valid id, and everybody when it is empty', async () => {
      const a = await picture();
      only('not-an-id');
      await step(a.id);
      expect(meta.publishes).toEqual([]);
      only('');
      await step(a.id);
      expect(meta.publishes).toHaveLength(1);
    });

    it('does not publish a prepared post once its workspace is off the list, even in the middle of the step', async () => {
      const post = await picture();
      only(A);
      meta.onRead = async () => only(B);
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'preparing', publish_attempt: 0 });
      await step(post.id);
      expect(meta.publishes).toEqual([]);
      only(A);
      meta.onRead = null;
      await step(post.id);
      expect(meta.publishes).toHaveLength(1);
      expect((await row(post.id)).status).toBe('published');
    });

    it('settles a started publish after its workspace left the list, and never sends it again', async () => {
      const post = await picture(), waiting = await picture();
      only(A);
      meta.publish = 'timeout';
      await step(post.id);
      only(B);
      await ready();
      expect(await tick()).toContain(A);
      expect(await runPostsDue(A)).toBe(1);
      await step(post.id);
      meta.containers.set(meta.publishes[0].container, 'PUBLISHED');
      await step(post.id);
      expect((await row(post.id)).status).toBe('published');
      expect((await row(waiting.id)).status).toBe('scheduled');
      expect(meta.publishes).toHaveLength(1);
    });

    it('starts no send that a stopped worker left, and refuses "try again", while the workspace is off the list', async () => {
      const post = await picture();
      only(A);
      await step(post.id);
      await db.query("DELETE FROM outbound_intents WHERE account_id=$1", [A]);
      await db.query('BEGIN');
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query("UPDATE instagram_scheduled_posts SET status='publishing', published_at=NULL, media_id=NULL, permalink=NULL, publish_started_at=now() WHERE id=$1", [post.id]);
      await db.query('COMMIT');
      only(B);
      await step(post.id);
      expect(meta.publishes).toHaveLength(1);
      await age(post.id, 'publish_started_at', 6 * MINUTE);
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'needs_look', reason_code: 'missed_time' });
      expect(await code(resolvePost(asAdmin, post.id, 'try_again'))).toBe('instagram_not_enabled');
      expect((await resolvePost(asAdmin, post.id, 'drop')).status).toBe('cancelled');
    });

    it('queues a listed workspace first, and also when others fill the scan', async () => {
      await picture();
      await pictureOfB();
      only(B);
      expect(await tick()).toEqual([B, A]);
      only(A);
      expect(await tick()).toEqual([A, B]);
      // The scan names a limited number of workspaces: here it has no room for B. An id of no workspace changes nothing.
      only(randomUUID(), B);
      vi.spyOn(getWorkerPrisma(), '$queryRaw').mockResolvedValueOnce([{ account_id: A }] as never);
      expect(await tick()).toEqual([B, A]);
      await db.query('DELETE FROM instagram_scheduled_posts WHERE account_id=$1', [B]);
      expect(await tick()).toEqual([A]);
    });
  });

  describe('not published', () => {
    it('shows a post that is more than 60 minutes late', async () => {
      const post = await picture();
      await age(post.id, 'scheduled_at', 61 * MINUTE);
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'needs_look', reason_code: 'missed_time' });
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('media_publish'))).toBe(false);
    });

    it('waits while the daily limit is used up, then shows the post', async () => {
      const post = await picture();
      meta.limit = { used: 50, total: 50 };
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'preparing', reason_code: 'limit_reached' });
      await age(post.id, 'scheduled_at', 61 * MINUTE);
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'needs_look', reason_code: 'limit_reached' });
      expect(meta.publishes).toEqual([]);
    });

    it('handles a container with an error, one that never finishes and one that expired', async () => {
      const bad = await picture(), slow = await picture(), old = await picture();
      meta.newContainer = 'ERROR';
      await step(bad.id);
      expect(await row(bad.id)).toMatchObject({ status: 'failed', reason_code: 'container_error' });
      meta.newContainer = 'IN_PROGRESS';
      await step(slow.id);
      expect((await row(slow.id)).status).toBe('preparing');
      await age(slow.id, 'container_created_at', 31 * MINUTE);
      await step(slow.id);
      expect(await row(slow.id)).toMatchObject({ status: 'failed', reason_code: 'container_timeout' });
      meta.newContainer = 'EXPIRED';
      await step(old.id);
      expect(await row(old.id)).toMatchObject({ status: 'preparing', container_id: null });
      meta.newContainer = 'FINISHED';
      await step(old.id);
      expect((await row(old.id)).status).toBe('published');
    });

    it('tries again when Meta cannot be reached, and stops when it refuses the file', async () => {
      const post = await picture(), refused = await picture();
      meta.createFails = { status: 500, code: 2 };
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'preparing', reason_code: 'meta_unreachable' });
      // Meta's own trouble also comes as a 400.
      meta.createFails = { status: 400, code: -1 };
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'preparing', reason_code: 'meta_unreachable' });
      meta.createFails = { status: 400, code: 9004 };
      await step(refused.id);
      expect(await row(refused.id)).toMatchObject({ status: 'failed', reason_code: 'container_error' });
      meta.createFails = null;
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'published', reason_code: null });
    });

    it.each([
      ['account_disconnected', "UPDATE instagram_accounts SET status='disconnected' WHERE id=$1"],
      ['permission_missing', "UPDATE instagram_accounts SET scopes=ARRAY['instagram_business_basic'] WHERE id=$1"],
    ])('does not publish with %s, also when it happens while the post is prepared', async (reason, sql) => {
      const before = await picture(), during = await picture();
      meta.onCreate = async () => { await db.query(sql, [ig1]); };
      await step(during.id);
      expect(await row(during.id)).toMatchObject({ status: 'needs_look', reason_code: reason });
      await step(before.id);
      expect(await row(before.id)).toMatchObject({ status: 'needs_look', reason_code: reason });
      expect(meta.publishes).toEqual([]);
      expect(await code(picture())).toBe(reason);
    });
  });

  describe('change and cancel', () => {
    it('before: the new content is published, an old version is refused', async () => {
      const post = await picture({ mode: 'schedule', scheduled_at: inMs(10 * MINUTE) });
      await step(post.id);
      const changed = await changePost(asOwner, post.id, { version: 1, caption: 'New words' });
      expect(changed).toMatchObject({ status: 'scheduled', version: 2, caption: 'New words' });
      expect((await row(post.id)).container_id).toBeNull();
      expect(await changePost(asAdmin, post.id, { version: 1, caption: 'Old view' }).catch((e) => e)).toMatchObject({ code: 'version_changed', status: 409, post: { version: 2 } });
      await changePost(asOwner, post.id, { version: 2, mode: 'now' });
      await step(post.id);
      expect(meta.live.map((m) => m.caption)).toEqual(['New words']);
    });

    it('during preparation: the old content is thrown away, a cancelled post is not published', async () => {
      const post = await picture(), stopped = await picture();
      meta.onCreate = async () => { meta.onCreate = null; await changePost(asOwner, post.id, { version: 1, caption: 'Better' }); };
      await step(post.id);
      expect(await row(post.id)).toMatchObject({ status: 'scheduled', container_id: null, version: 2 });
      expect(meta.publishes).toEqual([]);
      meta.onCreate = async () => { meta.onCreate = null; await changePost(asOwner, stopped.id, { version: 1, status: 'cancelled' }); };
      await step(stopped.id);
      expect((await row(stopped.id)).status).toBe('cancelled');
      expect(meta.publishes).toEqual([]);
      await step(post.id);
      expect(meta.live.map((m) => m.caption)).toEqual(['Better']);
    });

    it('from "publishing" on: refused', async () => {
      const post = await picture();
      const answers: string[] = [];
      meta.onPublish = async () => {
        answers.push(await code(changePost(asOwner, post.id, { version: 1, status: 'cancelled' })), await code(changePost(asOwner, post.id, { version: 1, caption: 'x' })));
      };
      await step(post.id);
      expect(answers).toEqual(['not_changeable', 'not_changeable']);
      expect(await code(changePost(asOwner, post.id, { version: 1, status: 'cancelled' }))).toBe('not_changeable');
      expect(meta.live.map((m) => m.caption)).toEqual([post.caption]);
    });

    it('makes carousel items again for another account, and gives a removed file free', async () => {
      const [a, b, c] = [await file(), await file(), await file()];
      const post = await createPost(asOwner, { instagram_account_id: ig1, kind: 'carousel', files: [{ id: a }, { id: b }, { id: c }], mode: 'schedule', scheduled_at: inMs(5 * MINUTE) });
      await step(post.id);
      expect(meta.made).toHaveLength(4);
      await changePost(asOwner, post.id, { version: 1, instagram_account_id: ig2, mode: 'now' });
      await step(post.id);
      expect(meta.made.slice(4).map((m) => m.ig)).toEqual([IG2, IG2, IG2, IG2]);
      expect(meta.publishes).toMatchObject([{ ig: IG2 }]);
      const draft = await createPost(asOwner, { instagram_account_id: ig1, kind: 'carousel', files: [{ id: await file() }, { id: c }].slice(0, 1), mode: 'draft' });
      const kept = draft.files[0].id, extra = await file();
      expect((await changePost(asOwner, draft.id, { version: 1, files: [{ id: extra }, { id: kept, alt_text: 'Two' }] })).files.map((f) => [f.id, f.altText])).toEqual([[extra, null], [kept, 'Two']]);
      expect((await changePost(asOwner, draft.id, { version: 2, files: [{ id: kept }] })).files.map((f) => f.id)).toEqual([kept]);
      // The time of a draft can be set and taken away again.
      expect((await changePost(asOwner, draft.id, { version: 3, scheduled_at: inMs(30 * MINUTE) })).scheduledAt).not.toBeNull();
      expect(await changePost(asOwner, draft.id, { version: 4, mode: 'draft', scheduled_at: null })).toMatchObject({ status: 'draft', scheduledAt: null });
      expect(await createPost(asOwner, { instagram_account_id: ig1, kind: 'picture', files: [{ id: extra }], mode: 'draft' })).toMatchObject({ status: 'draft' });
    });
  });

  describe('needs a look', () => {
    async function unclear(): Promise<PostView> {
      const post = await picture();
      meta.publish = 'timeout';
      await step(post.id);
      await age(post.id, 'publish_started_at', 6 * MINUTE);
      await step(post.id);
      meta.publish = 'ok';
      return getPost(asOwner, post.id);
    }

    it('"try again" starts one new attempt, with a new key and a new container', async () => {
      const post = await unclear();
      expect(post.status).toBe('needs_look');
      const [first, second] = await Promise.all([code(resolvePost(asOwner, post.id, 'try_again')), code(resolvePost(asAdmin, post.id, 'try_again'))]);
      expect([first, second].sort()).toEqual(['not_open', 'ok']);
      await step(post.id);
      await step(post.id);
      expect(meta.publishes).toHaveLength(2);
      expect(new Set(meta.publishes.map((p) => p.container)).size).toBe(2);
      expect(await intents(post.id)).toMatchObject([{ status: 'failed', key: `${A}:ig-post:${post.id}:1` }, { status: 'accepted', key: `${A}:ig-post:${post.id}:2` }]);
    });

    it('"try again" is refused when the container says published, or cannot be read', async () => {
      const post = await unclear();
      meta.blind = true;
      expect(await code(resolvePost(asOwner, post.id, 'try_again'))).toBe('check_failed');
      expect((await row(post.id)).status).toBe('needs_look');
      meta.blind = false;
      meta.containers.set(meta.publishes[0].container, 'PUBLISHED');
      expect(await resolvePost(asOwner, post.id, 'try_again').catch((e) => e)).toMatchObject({ code: 'already_published', post: { status: 'published' } });
      await step(post.id);
      expect(meta.publishes).toHaveLength(1);
    });

    it('"try again" gives way to "it was sent" given in the review list at the same moment', async () => {
      const post = await unclear();
      const intent = (await intents(post.id))[0].id as string;
      meta.onRead = async () => { meta.onRead = null; await resolveNeedsReview(asAdmin, intent, 'was_sent'); };
      expect(await code(resolvePost(asOwner, post.id, 'try_again'))).toBe('not_open');
      expect((await row(post.id)).status).toBe('needs_look');
      expect(await code(resolvePost(asOwner, post.id, 'try_again'))).toBe('already_published');
      await step(post.id);
      expect(meta.publishes).toHaveLength(1);
    });

    it.each([100, 24])('"try again" works after a day, when Meta has forgotten the container (code %i)', async (forgotten) => {
      const post = await unclear();
      meta.forgotten = forgotten;
      expect(await code(resolvePost(asOwner, post.id, 'try_again'))).toBe('check_failed');
      await age(post.id, 'container_created_at', 24 * 60 * MINUTE);
      expect(await resolvePost(asOwner, post.id, 'try_again')).toMatchObject({ status: 'scheduled' });
    });

    it('"it is on Instagram" and "do not publish" settle it for good; members and others cannot', async () => {
      const post = await unclear(), other = await unclear();
      expect(await code(resolvePost(asAgent, post.id, 'published'))).toBe('forbidden');
      expect(await code(resolvePost(asB, post.id, 'published'))).toBe('not_found');
      expect(await resolvePost(asOwner, post.id, 'published')).toMatchObject({ status: 'published' });
      expect(await resolvePost(asOwner, other.id, 'drop')).toMatchObject({ status: 'cancelled' });
      expect(await code(resolvePost(asOwner, other.id, 'try_again'))).toBe('not_open');
      expect((await listNeedsReview(asOwner)).total).toBe(0);
      const audit = await db.query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='instagram_post.resolved' AND resource_id=ANY($2)", [A, [post.id, other.id]]);
      expect(audit.rows).toHaveLength(2);
    });

    it('the general review list never frees the key', async () => {
      const post = await unclear(), sent = await unclear();
      const list = await listNeedsReview(asOwner, { kind: 'instagram_post' });
      expect(list.items).toHaveLength(2);
      expect(list.items.every((i) => i.kind === 'instagram_post' && !i.can_send_again)).toBe(true);
      const intentOf = async (id: string) => (await intents(id))[0].id as string;
      expect(await resolveNeedsReview(asOwner, await intentOf(post.id), 'send_again')).toMatchObject({ requeued: false });
      expect(await intents(post.id)).toMatchObject([{ status: 'failed', key: `${A}:ig-post:${post.id}:1` }]);
      await step(post.id);
      expect((await row(post.id)).status).toBe('needs_look');
      await resolveNeedsReview(asOwner, await intentOf(sent.id), 'was_sent');
      // Before its job ran: a "try again" finds the answer.
      expect(await code(resolvePost(asOwner, sent.id, 'try_again'))).toBe('already_published');
      const third = await unclear();
      await resolveNeedsReview(asOwner, await intentOf(third.id), 'was_sent');
      const job = await db.query("SELECT type, payload FROM jobs WHERE tenant_id=$1 AND dedupe_key=$2", [A, `ig-post-reviewed:${await intentOf(third.id)}`]);
      expect(job.rows).toEqual([{ type: 'instagram.post_step', payload: { postId: third.id } }]);
      await runPostStep(A, { postId: third.id });
      expect((await row(third.id)).status).toBe('published');
      expect(meta.publishes).toHaveLength(3);
    });
  });

  describe('creating', () => {
    it('checks the text, the files and the time', async () => {
      const make = (more: Partial<PostCreateInput>) => code(picture(more));
      expect(await make({ caption: '😀'.repeat(2200) })).toBe('ok');
      expect(await make({ caption: 'a'.repeat(2201) })).toBe('caption_too_long');
      expect(await make({ caption: '#añb '.repeat(31) })).toBe('too_many_hashtags');
      expect(await make({ caption: '@shop.one '.repeat(21) })).toBe('too_many_mentions');
      expect(await make({ caption: 'me@shop.com '.repeat(21) })).toBe('ok');
      expect(await make({ kind: 'story' })).toBe('caption_not_allowed');
      expect(await make({ files: [] })).toBe('file_count');
      expect(await make({ kind: 'carousel' })).toBe('file_count');
      expect(await make({ kind: 'reel' })).toBe('file_kind');
      expect(await make({ files: [{ id: await file(asOwner, 'video') }] })).toBe('file_kind');
      expect(await make({ files: [{ id: await file(asOwner, 'picture', [1000, 2000]) }] })).toBe('file_shape');
      expect(await make({ kind: 'story', caption: null, files: [{ id: await file(asOwner, 'picture', [1080, 1920]) }] })).toBe('ok');
      expect(await make({ files: [{ id: await file(asOwner, 'video'), alt_text: 'x' }], kind: 'reel' })).toBe('alt_text_not_allowed');
      expect(await make({ files: [{ id: await file(), alt_text: 'x'.repeat(1001) }] })).toBe('alt_text_too_long');
      expect(await make({ mode: 'schedule', scheduled_at: inMs(-5 * MINUTE) })).toBe('time_past');
      expect(await make({ mode: 'schedule', scheduled_at: inMs(91 * 24 * 60 * MINUTE) })).toBe('time_too_far');
      expect((await db.query('SELECT count(*)::int AS n FROM instagram_scheduled_posts WHERE account_id=$1', [A])).rows[0].n).toBe(3);
    });

    it('takes a file once, so a double click makes one post', async () => {
      const id = await file();
      const results = await Promise.all([1, 2].map(() => code(picture({ files: [{ id }] }))));
      expect(results.sort()).toEqual(['file_unavailable', 'ok']);
    });

    it('refuses members, other workspaces, the demo workspace and a plan without Instagram', async () => {
      expect(await code(createPost(asAgent, { instagram_account_id: ig1, kind: 'picture', mode: 'draft' }))).toBe('forbidden');
      expect(await code(picture({ instagram_account_id: igB }))).toBe('account_not_found');
      expect(await code(picture({ files: [{ id: await file(asB as never) }] }))).toBe('file_unavailable');
      const mine = await picture();
      expect(await code(getPost(asB, mine.id))).toBe('not_found');
      expect(await code(getPostFile(asB, mine.files[0].id))).toBe('not_found');
      expect(await code(changePost(asB, mine.id, { version: 1, status: 'cancelled' }))).toBe('not_found');
      expect((await listPosts(asB, { instagramAccountId: null, statuses: [], page: 0 })).total).toBe(0);
      await runPostStep(B, { postId: mine.id });
      expect((await row(mine.id)).status).toBe('scheduled');
      await db.query('UPDATE accounts SET is_demo=true WHERE id=$1', [A]);
      try {
        expect(await code(picture())).toBe('workspace_blocked');
        await step(mine.id);
        expect(await row(mine.id)).toMatchObject({ status: 'needs_look', reason_code: 'workspace_blocked' });
        expect(meta.publishes).toEqual([]);
      } finally {
        await db.query('UPDATE accounts SET is_demo=false WHERE id=$1', [A]);
      }
      const plan = `posts_${seed}`, planned = await picture();
      await db.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'No Instagram','{"instagram":false}','{}')`, [plan]);
      await db.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [A, plan]);
      try {
        expect(await code(picture())).toBe('plan_limit');
        await step(planned.id);
        expect((await row(planned.id)).status).toBe('needs_look');
        expect(meta.publishes).toEqual([]);
      } finally {
        await db.query('DELETE FROM account_subscriptions WHERE account_id=$1', [A]);
        await db.query('DELETE FROM plans WHERE id=$1', [plan]);
      }
    });

    it('lists by account and state, drafts first', async () => {
      const draft = await picture({ mode: 'draft' });
      const far = await picture({ mode: 'schedule', scheduled_at: inMs(3 * 60 * MINUTE), instagram_account_id: ig2 });
      const near = await picture({ mode: 'schedule', scheduled_at: inMs(60 * MINUTE) });
      const ids = async (filter: Partial<Parameters<typeof listPosts>[1]>) => (await listPosts(asAgent, { instagramAccountId: null, statuses: [], page: 0, ...filter })).posts.map((p) => p.id);
      expect(await ids({})).toEqual([draft.id, far.id, near.id]);
      expect(await ids({ statuses: ['scheduled', 'failed'] })).toEqual([far.id, near.id]);
      expect(await ids({ instagramAccountId: ig2 })).toEqual([far.id]);
      expect(await listPosts(asAgent, { instagramAccountId: null, statuses: [], page: 3 })).toMatchObject({ posts: [], total: 3 });
    });
  });

  // ---------------------------------------------------------------- v3.3-e
  describe('auto DM and first comment (v3.3-e)', () => {
    const NODES = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } }, { node_key: 'pr', node_type: 'ig_private_reply', config: { text: 'Here is the link', next_node_key: 'done' } },
      { node_key: 'done', node_type: 'end', config: {} }];
    const receipts: string[] = [];
    let n = 0;
    const newCode = () => `bx${(36 ** 3 + ++n).toString(36)}`;
    const waits = (value: string, more: Record<string, unknown> = {}) => ({ post_scope: 'caption_code', caption_code: value, code_after: new Date(Date.now() - 60_000).toISOString(), ...more });
    /** An automation; turned on with `config` unless `off`. */
    async function flow(config: Record<string, unknown>, { account = A, user = owner, off = false } = {}): Promise<string> {
      const id = (await db.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,extra_triggers,entry_node_id,channel_scope)
        VALUES($1,$2,'Guide','ig_comment',$3,'[]','start','instagram') RETURNING id::text AS id`, [account, user, config])).rows[0].id as string;
      if (!off) await turnOn(id, config, account, user);
      return id;
    }
    async function turnOn(id: string, config: Record<string, unknown>, account = A, user = owner): Promise<void> {
      const version = (await db.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,'ig_comment',$3,'[]','start','{}'::jsonb,'instagram',$4,$5) RETURNING id::text AS id`, [account, id, config, JSON.stringify(NODES), user])).rows[0].id;
      await db.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, id]);
    }
    const links = async (flowId: string) => (await db.query('SELECT code, media_id, instagram_account_id::text AS ig, trigger_index, permalink FROM instagram_caption_code_bindings WHERE flow_id=$1', [flowId])).rows;
    const jobsOf = async (id: string) => (await db.query("SELECT dedupe_key AS key FROM jobs WHERE tenant_id=$1 AND type='instagram.first_comment' AND payload->>'postId'=$2 ORDER BY created_at", [A, id])).rows.map((r) => r.key as string);
    const comment = (id: string, account = A) => handleInstagramJob(account, 'instagram.first_comment', { postId: id });
    const sends = async (id: string) => (await db.query('SELECT id::text AS id, status FROM outbound_intents WHERE idempotency_key=$1', [`${A}:ig-first-comment:${id}`])).rows;
    /** Back to before "published" was stored, past the database's guard. */
    async function unsettle(id: string): Promise<void> {
      await db.query('BEGIN');
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query("UPDATE instagram_scheduled_posts SET status='needs_look' WHERE id=$1", [id]);
      await db.query('COMMIT');
    }
    /** A comment by a customer (or `from`), and which automations are asked to answer it. */
    async function say(media: string, from: Record<string, unknown> = { id: nextId() }): Promise<string[] | null> {
      const id = nextId();
      const body = { object: 'instagram', entry: [{ id: IG1, time: Date.now(), changes: [{ field: 'comments', value: { id, text: 'link please', media: { id: media }, from } }] }] };
      const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
      receipts.push(receiptId);
      await processInstagramWebhookJob({ receiptId });
      const event = (await db.query('SELECT id::text AS id FROM instagram_comment_events WHERE comment_id=$1', [id])).rows[0];
      if (!event) return null;
      const job = (await db.query("SELECT payload FROM jobs WHERE type='instagram.private_reply' AND dedupe_key=$1", [`igpr:${event.id}`])).rows[0];
      return ((job?.payload?.flows ?? []) as { flowId: string }[]).map((f) => f.flowId);
    }
    afterEach(async () => { await db.query('DELETE FROM flows WHERE account_id=ANY($1::uuid[])', [[A, B]]); });
    afterAll(async () => {
      await db.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
      await db.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
    });

    describe('linking the automation', () => {
      it('publishes, comments and answers a comment on exactly that post, with only posting switched on', async () => {
        const value = newCode(), id = await flow(waits(value));
        const post = await picture({ auto_dm: { flow_id: id, code: value }, first_comment: ' More in our bio ' });
        expect(post).toMatchObject({ autoDm: { flowId: id, flowName: 'Guide', code: value, live: true, linked: false }, firstComment: { text: 'More in our bio', status: 'none', reasonCode: null } });
        await step(post.id);
        const media = meta.live[0].id;
        // The code is only the key of the link.
        expect(JSON.stringify(meta.made)).not.toContain(value);
        expect(await links(id)).toEqual([{ code: value, media_id: media, ig: ig1, trigger_index: 0, permalink: `https://www.instagram.com/p/${media}/` }]);
        expect(await jobsOf(post.id)).toEqual([`ig-first-comment:${post.id}`]);
        await comment(post.id);
        expect(meta.comments).toEqual([{ media, text: 'More in our bio', token: 'Bearer token-shop' }]);
        expect(await getPost(asAgent, post.id)).toMatchObject({ status: 'published', autoDm: { linked: true }, firstComment: { status: 'posted' } });
        expect((await row(post.id)).first_comment_id).toMatch(/^\d+$/);
        expect(await say(media)).toEqual([id]);
        expect(await say(nextId()) ?? []).toEqual([]);
        // Our own comment, also when Meta names the account by another id.
        expect(await say(media, { id: IG1 })).toBeNull();
        expect(await say(media, { id: nextId(), username: 'shop' })).toBeNull();
        expect(await listFlowPosts(asAgent, id)).toEqual([{ code: value, postId: post.id, status: 'published', scheduledAt: expect.any(String) }]);
        expect(await listCaptionCodeBindings(asAgent, id)).toMatchObject([{ code: value, mediaId: media }]);
        // Off, or not for this workspace: it listens to nothing, and is there again afterwards.
        vi.stubEnv('IG_PUBLISHING_ACCOUNTS', B);
        expect(await say(media) ?? []).toEqual([]);
        expect(await code(listCaptionCodeBindings(asAgent, id))).toBe('instagram_not_enabled');
        vi.stubEnv('IG_PUBLISHING_ACCOUNTS', '');
        expect(await say(media)).toEqual([id]);
      });

      it('links once, however often and by how many workers the post is settled', async () => {
        const value = newCode(), id = await flow(waits(value));
        const post = await picture({ auto_dm: { flow_id: id, code: value }, first_comment: 'Hi' });
        await Promise.all([runPostStep(A, { postId: post.id }), runPostStep(A, { postId: post.id })]);
        // Settled again by three workers, as after a crash before "published" was stored.
        await unsettle(post.id);
        await Promise.all([1, 2, 3].map(() => runPostStep(A, { postId: post.id })));
        expect((await row(post.id)).status).toBe('published');
        expect(await links(id)).toHaveLength(1);
        expect(await jobsOf(post.id)).toHaveLength(1);
        expect(meta.publishes).toHaveLength(1);
      });

      it('links when the id is found later: after a lost answer, or after a person says it is there', async () => {
        const first = newCode(), second = newCode(), a = await flow(waits(first)), b = await flow(waits(second));
        const lost = await picture({ auto_dm: { flow_id: a, code: first }, first_comment: 'One' });
        meta.publish = 'lost';
        const unseen = async () => { meta.onPublish = null; meta.blind = true; };
        meta.onPublish = unseen;
        await step(lost.id);
        expect((await row(lost.id)).status).toBe('publishing');
        expect(await links(a)).toEqual([]);
        expect(await jobsOf(lost.id)).toEqual([]);
        meta.blind = false;
        await step(lost.id);
        expect(await links(a)).toMatchObject([{ media_id: meta.live[0].id }]);
        expect(await jobsOf(lost.id)).toHaveLength(1);

        const unclear = await picture({ auto_dm: { flow_id: b, code: second }, first_comment: 'Two' });
        meta.onPublish = unseen;
        await step(unclear.id);
        await age(unclear.id, 'publish_started_at', 6 * MINUTE);
        await step(unclear.id);
        expect(await row(unclear.id)).toMatchObject({ status: 'needs_look', first_comment_status: 'none' });
        await Promise.all([resolvePost(asOwner, unclear.id, 'published'), code(resolvePost(asAdmin, unclear.id, 'published'))]);
        expect(await links(b)).toMatchObject([{ media_id: meta.live[1].id }]);
        await comment(unclear.id);
        expect(meta.comments.map((c) => c.text)).toEqual(['Two']);
      });

      it('leaves both open when the id cannot be found, says so, and catches up if it is found after all', async () => {
        const value = newCode(), id = await flow(waits(value));
        const post = await picture({ caption: 'twice', auto_dm: { flow_id: id, code: value }, first_comment: 'Hi' });
        meta.live.push({ ig: IG1, id: nextId(), caption: 'twice', type: 'IMAGE' });
        meta.publish = 'lost';
        await step(post.id);
        expect((await row(post.id)).status).toBe('publishing');
        await age(post.id, 'publish_started_at', 6 * MINUTE);
        await step(post.id);
        expect(await getPost(asOwner, post.id)).toMatchObject({ status: 'published', autoDm: { live: true, linked: false }, firstComment: { status: 'failed', reasonCode: 'post_unknown' } });
        expect(await links(id)).toEqual([]);
        expect(await jobsOf(post.id)).toEqual([]);
        await comment(post.id);
        expect(meta.comments).toEqual([]);
        // Another worker settles it once only one post fits.
        meta.live = meta.live.slice(1);
        await unsettle(post.id);
        await step(post.id);
        expect(await links(id)).toMatchObject([{ media_id: meta.live[0].id }]);
        expect(await row(post.id)).toMatchObject({ status: 'published', first_comment_status: 'waiting', first_comment_reason: null });
        await comment(post.id);
        expect(meta.comments).toHaveLength(1);
      });

      it('asks for the id again while Instagram cannot be asked for it, at first and when a person says it is there', async () => {
        const value = newCode(), id = await flow(waits(value));
        const post = await picture({ auto_dm: { flow_id: id, code: value }, first_comment: 'Hi' });
        meta.publish = 'lost';
        meta.listDown = true;
        await step(post.id);
        expect(await row(post.id)).toMatchObject({ status: 'publishing', first_comment_status: 'none' });
        meta.listDown = false;
        await step(post.id);
        expect(await links(id)).toMatchObject([{ media_id: meta.live[0].id }]);
        expect(await row(post.id)).toMatchObject({ status: 'published', first_comment_status: 'waiting' });

        const other = await picture({ first_comment: 'Two' });
        meta.onPublish = async () => { meta.blind = true; };
        await step(other.id);
        await age(other.id, 'publish_started_at', 6 * MINUTE);
        await step(other.id);
        meta.listDown = true;
        expect(await code(resolvePost(asOwner, other.id, 'published'))).toBe('check_failed');
        expect(await row(other.id)).toMatchObject({ status: 'needs_look', first_comment_status: 'none' });
        meta.listDown = false;
        expect(await resolvePost(asOwner, other.id, 'published')).toMatchObject({ status: 'published', firstComment: { status: 'waiting' } });
        expect(meta.publishes).toHaveLength(2);
      });

      it('publishes without a link when the automation was deleted, also while the result is stored', async () => {
        const value = newCode(), other = newCode(), gone = await flow(waits(value)), going = await flow(waits(other));
        const post = await picture({ auto_dm: { flow_id: gone, code: value } }), racing = await picture({ auto_dm: { flow_id: going, code: other } });
        await db.query('DELETE FROM flows WHERE id=$1', [gone]);
        expect(await getPost(asOwner, post.id)).toMatchObject({ version: 1, status: 'scheduled', autoDm: { flowId: null, flowName: null, code: value, live: false } });
        await step(post.id);
        expect((await row(post.id)).status).toBe('published');
        // Deleted, but not committed yet, when the post is stored: one waits for the other, neither is stopped as a deadlock.
        const second = new pg.Client({ connectionString: ownerUrl });
        await second.connect();
        try {
          let deleting: Promise<unknown> = Promise.resolve();
          meta.onPublish = async () => {
            await second.query('BEGIN');
            await second.query('SELECT 1 FROM flows WHERE id=$1 FOR UPDATE', [going]);
            deleting = new Promise((done) => setTimeout(done, 700)).then(() => second.query('DELETE FROM flows WHERE id=$1', [going])).then(() => second.query('COMMIT'));
          };
          await step(racing.id);
          await deleting;
        } finally { await second.end(); }
        expect(await row(racing.id)).toMatchObject({ status: 'published', automation_flow_id: null, automation_code: other });
        // Stored at the first try: a deadlock would have made it read the post a second time.
        expect(fetchMock.mock.calls.filter(([u]) => new URL(String(u)).pathname.endsWith(`/${meta.live[1].id}`))).toHaveLength(1);
        expect(await links(going)).toEqual([]);
      });

      it('links an automation that is not turned on, which then answers once it is', async () => {
        const value = newCode(), config = waits(value), id = await flow(config, { off: true });
        const post = await picture({ auto_dm: { flow_id: id, code: value } });
        expect(post.autoDm).toMatchObject({ live: false });
        await step(post.id);
        const media = meta.live[0].id;
        expect(await say(media) ?? []).toEqual([]);
        await turnOn(id, config);
        expect((await getPost(asOwner, post.id)).autoDm).toMatchObject({ live: true, linked: true });
        expect(await say(media)).toEqual([id]);
      });

      it('and the caption poll at the same moment make one link', async () => {
        vi.stubEnv('IG_CAPTION_CODE_ENABLED', 'true');
        const value = newCode(), id = await flow(waits(value));
        const post = await picture({ caption: `New #${value}`, auto_dm: { flow_id: id, code: value } });
        meta.onPublish = async () => { meta.onPublish = null; setTimeout(() => { polls.push(runCaptionCodePoll(A), runCaptionCodePoll(A)); }, 0); };
        const polls: Promise<unknown>[] = [];
        await step(post.id);
        await Promise.all([...polls, runCaptionCodePoll(A)]);
        expect(await links(id)).toMatchObject([{ media_id: meta.live[0].id }]);
        // A code that somebody wrote under another post first stays there: this post then says it has no link.
        const early = newCode(), taken = await flow(waits(early));
        const later = await picture({ mode: 'schedule', scheduled_at: inMs(5 * MINUTE), auto_dm: { flow_id: taken, code: early } });
        meta.live.push({ ig: IG1, id: nextId(), caption: `By hand #${early}`, type: 'IMAGE' });
        await runCaptionCodePoll(A);
        await changePost(asOwner, later.id, { version: 1, mode: 'now' });
        await step(later.id);
        expect(await getPost(asOwner, later.id)).toMatchObject({ status: 'published', autoDm: { live: true, linked: false } });
        expect(await links(taken)).toHaveLength(1);
      });
    });

    describe('attaching', () => {
      const attach = (flowId: string, value: string, more: Partial<PostCreateInput> = {}) => code(picture({ mode: 'draft', auto_dm: { flow_id: flowId, code: value }, ...more }));

      it('takes only a waiting automation of this workspace for this account, once', async () => {
        const value = newCode(), id = await flow(waits(value)), foreignCode = newCode(), foreign = await flow(waits(foreignCode), { account: B, user: userB });
        expect(await attach(foreign, foreignCode)).toBe('automation_not_found');
        expect(await attach(randomUUID(), value)).toBe('automation_not_found');
        expect(await attach(id, newCode())).toBe('automation_not_waiting');
        const anyPost = await flow({ post_scope: 'any', caption_code: value });
        expect(await attach(anyPost, value)).toBe('automation_not_waiting');
        const elsewhere = newCode(), studio = await flow(waits(elsewhere, { instagram_account_id: ig2 }));
        expect(await attach(studio, elsewhere)).toBe('automation_other_account');
        expect(await attach(studio, elsewhere, { instagram_account_id: ig2 })).toBe('ok');
        const old = newCode(), stored = await flow(waits(old));
        await db.query("UPDATE flows SET status='archived' WHERE id=$1", [stored]);
        expect(await attach(stored, old)).toBe('automation_not_found');
        // Two at the same moment, and one later.
        expect((await Promise.all([attach(id, value), attach(id, value)])).sort()).toEqual(['automation_taken', 'ok']);
        expect(await attach(id, value)).toBe('automation_taken');
        // A code that is linked already.
        const used = newCode(), done = await flow(waits(used));
        await db.query("INSERT INTO instagram_caption_code_bindings(account_id,flow_id,trigger_index,code,instagram_account_id,media_id) VALUES($1,$2,0,$3,$4,'5')", [A, done, used, ig1]);
        expect(await attach(done, used)).toBe('automation_taken');
        // The database refuses another workspace's automation too.
        const mine = await picture({ mode: 'draft' });
        await expect(db.query('UPDATE instagram_scheduled_posts SET automation_flow_id=$2, automation_code=$3, automation_trigger_index=0 WHERE id=$1', [mine.id, foreign, foreignCode])).rejects.toThrow(/automation_flow_fkey/);
      });

      it('lists what can be attached: on and off, with the post that has it, never what another account listens for or what is linked', async () => {
        const [one, two, three, four] = [newCode(), newCode(), newCode(), newCode()];
        const on = await flow(waits(one)), off = await flow(waits(two), { off: true });
        await flow(waits(three, { instagram_account_id: ig2 }));
        const linked = await flow(waits(four));
        await db.query("INSERT INTO instagram_caption_code_bindings(account_id,flow_id,trigger_index,code,instagram_account_id,media_id) VALUES($1,$2,0,$3,$4,'5')", [A, linked, four, ig1]);
        await flow({ post_scope: 'any' });
        await flow(waits(newCode()), { account: B, user: userB });
        const post = await picture({ mode: 'draft', auto_dm: { flow_id: on, code: one } });
        const list = await listWaitingAutomations(asAgent, ig1);
        expect(list.sort((x, y) => x.code.localeCompare(y.code))).toEqual([{ flowId: on, name: 'Guide', code: one, live: true, postId: post.id }, { flowId: off, name: 'Guide', code: two, live: false, postId: null }]);
        vi.stubEnv('IG_PUBLISHING_ENABLED', '');
        expect(await code(listWaitingAutomations(asAgent, ig1))).toBe('instagram_not_enabled');
      });

      it('is given free by a cancelled or failed post, is taken off, and moves to another account only when it listens there', async () => {
        const value = newCode(), id = await flow(waits(value, { instagram_account_id: ig1 })), dm = { flow_id: id, code: value };
        const cancelled = await picture({ mode: 'draft', auto_dm: dm });
        await changePost(asOwner, cancelled.id, { version: 1, status: 'cancelled' });
        const failed = await picture({ auto_dm: dm });
        meta.newContainer = 'ERROR';
        await step(failed.id);
        expect((await row(failed.id)).status).toBe('failed');
        meta.newContainer = 'FINISHED';
        const third = await picture({ mode: 'draft', auto_dm: dm, first_comment: 'Hi' });
        expect(await code(changePost(asOwner, third.id, { version: 1, instagram_account_id: ig2 }))).toBe('automation_other_account');
        expect(await changePost(asOwner, third.id, { version: 1, auto_dm: null, first_comment: '  ' })).toMatchObject({ version: 2, autoDm: null, firstComment: null });
        const fourth = await picture({ mode: 'draft', auto_dm: dm });
        expect(await code(changePost(asOwner, third.id, { version: 2, auto_dm: dm }))).toBe('automation_taken');
        // Sending the same choice again is no conflict with itself.
        expect((await changePost(asOwner, fourth.id, { version: 1, auto_dm: dm })).autoDm).toMatchObject({ flowId: id });
        expect(await links(id)).toEqual([]);
      });

      it('refuses both on a story, a comment that is too long, and members', async () => {
        const value = newCode(), id = await flow(waits(value)), dm = { flow_id: id, code: value };
        const story = { kind: 'story' as const, caption: null };
        expect(await code(picture({ ...story, first_comment: 'Hi' }))).toBe('first_comment_not_allowed');
        expect(await code(picture({ ...story, auto_dm: dm }))).toBe('auto_dm_not_allowed');
        expect(await code(picture({ first_comment: '😀'.repeat(2201) }))).toBe('first_comment_too_long');
        const post = await picture({ mode: 'draft', first_comment: '😀'.repeat(2200), auto_dm: dm });
        expect(await code(changePost(asOwner, post.id, { version: 1, kind: 'story', caption: null }))).toBe('first_comment_not_allowed');
        expect(await code(changePost(asOwner, post.id, { version: 1, kind: 'story', caption: null, first_comment: null }))).toBe('auto_dm_not_allowed');
        expect(await changePost(asOwner, post.id, { version: 1, kind: 'story', caption: null, first_comment: null, auto_dm: null })).toMatchObject({ kind: 'story' });
        expect(await code(createPost(asAgent, { instagram_account_id: ig1, kind: 'picture', mode: 'draft', first_comment: 'Hi' }))).toBe('forbidden');
      });
    });

    describe('moving a post', () => {
      it('before and after its container exists: published once, at the new time, with its automation', async () => {
        const value = newCode(), id = await flow(waits(value));
        const post = await picture({ mode: 'schedule', scheduled_at: inMs(20 * MINUTE), auto_dm: { flow_id: id, code: value }, first_comment: 'Hi' });
        const at = inMs(10 * MINUTE);
        expect(await changePost(asAdmin, post.id, { version: 1, scheduled_at: at })).toMatchObject({ version: 2, status: 'scheduled', scheduledAt: at, autoDm: { flowId: id }, firstComment: { text: 'Hi' } });
        await step(post.id);
        expect((await row(post.id)).container_id).not.toBeNull();
        // Its automation was changed meanwhile: moving still works.
        await db.query('UPDATE flows SET trigger_config=$2 WHERE id=$1', [id, { post_scope: 'any' }]);
        await changePost(asAdmin, post.id, { version: 2, scheduled_at: inMs(60 * MINUTE) });
        expect(await row(post.id)).toMatchObject({ status: 'scheduled', container_id: null });
        expect(await runPostsDue(A)).toBe(0);
        await changePost(asAdmin, post.id, { version: 3, mode: 'now' });
        await step(post.id);
        expect(meta.publishes).toHaveLength(1);
        expect(meta.made).toHaveLength(2);
        expect(await links(id)).toHaveLength(1);
      });

      it('during publishing is refused; of two moves at once one wins', async () => {
        const post = await picture(), other = await picture({ mode: 'schedule', scheduled_at: inMs(60 * MINUTE) });
        const answers: string[] = [];
        meta.onPublish = async () => { answers.push(await code(changePost(asOwner, post.id, { version: 1, scheduled_at: inMs(30 * MINUTE) }))); };
        await step(post.id);
        expect(answers).toEqual(['not_changeable']);
        const times = [inMs(90 * MINUTE), inMs(120 * MINUTE)];
        const moves = await Promise.all(times.map((t) => code(changePost(asOwner, other.id, { version: 1, scheduled_at: t }))));
        expect(moves.sort()).toEqual(['ok', 'version_changed']);
        expect((await row(other.id)).version).toBe(2);
      });
    });

    describe('the first comment', () => {
      const published = async (more: Partial<PostCreateInput> = {}) => { const post = await picture({ first_comment: 'Hi all', ...more }); await step(post.id); return post; };

      it('is posted once by simultaneous and repeated jobs, and no lock is held during the call', async () => {
        const post = await published();
        meta.onComment = async () => { await db.query('SELECT 1 FROM instagram_scheduled_posts WHERE id=$1 FOR UPDATE NOWAIT', [post.id]); await new Promise((done) => setTimeout(done, 150)); };
        await Promise.all([comment(post.id), comment(post.id), comment(post.id)]);
        await comment(post.id);
        expect(meta.comments).toHaveLength(1);
        expect(await getPost(asOwner, post.id)).toMatchObject({ firstComment: { status: 'posted', reasonCode: null } });
        expect(await sends(post.id)).toMatchObject([{ status: 'accepted' }]);
        // The worker died after the send was recorded and before the post was: stored from the record.
        await db.query("UPDATE instagram_scheduled_posts SET first_comment_status='waiting', first_comment_id=NULL WHERE id=$1", [post.id]);
        await comment(post.id);
        expect(meta.comments).toHaveLength(1);
        expect((await row(post.id)).first_comment_id).toMatch(/^\d+$/);
      });

      it.each(['timeout', 'server_error', 'try_later'] as const)('is unknown after an unclear answer (%s), shown for review and never sent again', async (answer) => {
        const value = newCode(), id = await flow(waits(value));
        const post = await published({ auto_dm: { flow_id: id, code: value } });
        meta.comment = answer;
        await comment(post.id);
        meta.comment = 'ok';
        for (let i = 0; i < 3; i++) await comment(post.id);
        expect(meta.comments).toHaveLength(1);
        expect(await getPost(asOwner, post.id)).toMatchObject({ status: 'published', autoDm: { linked: true }, firstComment: { status: 'unknown', reasonCode: 'outcome_unknown' } });
        const { items } = await listNeedsReview(asOwner, { kind: 'instagram_comment' });
        expect(items).toMatchObject([{ kind: 'instagram_comment', can_send_again: false }]);
        const sent = answer !== 'timeout';
        expect(await resolveNeedsReview(asOwner, items[0].id, sent ? 'was_sent' : 'send_again')).toMatchObject({ requeued: false });
        expect(await jobsOf(post.id)).toEqual([`ig-first-comment:${post.id}`, `ig-first-comment-reviewed:${items[0].id}`]);
        await comment(post.id);
        expect((await getPost(asOwner, post.id)).firstComment).toMatchObject(sent ? { status: 'posted', reasonCode: null } : { status: 'failed', reasonCode: 'not_posted' });
        expect(meta.comments).toHaveLength(1);
        expect((await listNeedsReview(asOwner)).total).toBe(0);
      });

      it('does not wait for ever when its job gave up, and is not sent by that job much later', async () => {
        const post = await published(), shown = async () => (await getPost(asAgent, post.id)).firstComment;
        expect(await shown()).toMatchObject({ status: 'waiting', reasonCode: null });
        const job = (status: string) => db.query('UPDATE jobs SET status=$2 WHERE dedupe_key=$1', [`ig-first-comment:${post.id}`, status]);
        await job('failed');
        expect(await shown()).toMatchObject({ status: 'failed', reasonCode: 'not_sent' });
        // Something was sent, but storing what became of it failed: its record says it.
        for (const [status, seen] of [['dispatching', { status: 'unknown', reasonCode: 'outcome_unknown' }], ['failed', { status: 'failed', reasonCode: 'meta_rejected' }], ['accepted', { status: 'posted', reasonCode: null }]] as const) {
          await db.query('INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,$3) ON CONFLICT(idempotency_key) DO UPDATE SET status=EXCLUDED.status', [A, `${A}:ig-first-comment:${post.id}`, status]);
          expect(await shown()).toMatchObject(seen);
        }
        // The record is gone after 30 days, and somebody runs the failed job again.
        await db.query('DELETE FROM outbound_intents WHERE idempotency_key=$1', [`${A}:ig-first-comment:${post.id}`]);
        await db.query('BEGIN');
        await db.query("SET LOCAL session_replication_role='replica'");
        await db.query("UPDATE instagram_scheduled_posts SET updated_at=now() - interval '31 days' WHERE id=$1", [post.id]);
        await db.query('COMMIT');
        await job('pending');
        expect(await shown()).toMatchObject({ status: 'waiting' });
        await comment(post.id);
        expect(meta.comments).toEqual([]);
        expect(await row(post.id)).toMatchObject({ first_comment_status: 'failed', first_comment_reason: 'not_sent' });
      });

      it('of a worker that died during the call is unknown, not sent again', async () => {
        const post = await published();
        await db.query("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [A, `${A}:ig-first-comment:${post.id}`]);
        await comment(post.id);
        expect(meta.comments).toEqual([]);
        expect((await row(post.id)).first_comment_status).toBe('unknown');
      });

      it.each([['refused', 'meta_rejected'], ['throttled', 'rate_limited'], ['token', 'token_invalid']] as const)('that Meta refuses (%s) changes neither the post nor the auto DM', async (answer, reason) => {
        const value = newCode(), id = await flow(waits(value));
        const post = await published({ auto_dm: { flow_id: id, code: value } });
        meta.comment = answer;
        await comment(post.id);
        await comment(post.id);
        expect(await getPost(asOwner, post.id)).toMatchObject({ status: 'published', autoDm: { linked: true }, firstComment: { status: 'failed', reasonCode: reason } });
        expect(meta.comments).toHaveLength(1);
        expect((await listNeedsReview(asOwner)).total).toBe(0);
      });

      it.each([
        ['account_disconnected', "UPDATE instagram_accounts SET status='disconnected', access_token_enc=NULL WHERE id=$1"],
        ['permission_missing', "UPDATE instagram_accounts SET scopes=ARRAY['instagram_business_basic','instagram_business_content_publish'] WHERE id=$1"],
      ])('is not posted with %s', async (reason, sql) => {
        const post = await published(), token = (await db.query('SELECT access_token_enc AS t FROM instagram_accounts WHERE id=$1', [ig1])).rows[0].t;
        try {
          await db.query(sql, [ig1]);
          await comment(post.id);
        } finally { await db.query('UPDATE instagram_accounts SET access_token_enc=$2 WHERE id=$1', [ig1, token]); }
        expect(await row(post.id)).toMatchObject({ first_comment_status: 'failed', first_comment_reason: reason });
        expect(meta.comments).toEqual([]);
        expect(await sends(post.id)).toEqual([]);
      });

      it('is not posted once posting is off, by another workspace\'s job, or before the post is published', async () => {
        const post = await published(), waiting = await picture({ first_comment: 'Early', mode: 'schedule', scheduled_at: inMs(30 * MINUTE) });
        await comment(post.id, B);
        await comment(waiting.id);
        await comment('not-an-id');
        expect((await row(post.id)).first_comment_status).toBe('waiting');
        expect((await row(waiting.id)).first_comment_status).toBe('none');
        vi.stubEnv('IG_PUBLISHING_ENABLED', '');
        await comment(post.id);
        expect(await row(post.id)).toMatchObject({ first_comment_status: 'failed', first_comment_reason: 'publishing_off' });
        expect(meta.comments).toEqual([]);
      });

      it('has a result only the worker can write', async () => {
        const post = await picture({ mode: 'draft', first_comment: 'Hi' });
        for (const set of ["first_comment_status='posted'", "first_comment_id='1'", "first_comment_reason='x'"])
          await expect(withTenant(asOwner, (tx) => tx.$executeRawUnsafe(`UPDATE instagram_scheduled_posts SET ${set} WHERE id='${post.id}'`))).rejects.toThrow(/permission denied/);
        await expect(db.query("UPDATE instagram_scheduled_posts SET first_comment_status='waiting' WHERE id=$1", [post.id])).rejects.toThrow(/first_comment_status_check/);
      });
    });

    it('lists a range of days: by the time a post was published, or is planned for', async () => {
      const midnight = new Date(Date.now() + 3 * 24 * 60 * MINUTE); // stands for midnight in the workspace's zone
      midnight.setUTCHours(18, 30, 0, 0);
      const at = (ms: number) => new Date(midnight.getTime() + ms).toISOString();
      const before = await picture({ mode: 'schedule', scheduled_at: at(-1) }), first = await picture({ mode: 'schedule', scheduled_at: at(0) });
      const last = await picture({ mode: 'schedule', scheduled_at: at(24 * 60 * MINUTE - 1) });
      await picture({ mode: 'draft' });
      const range = (from: string, to: string) => postRange(from, to) as { from: Date; to: Date };
      const ids = async (from: string, to: string) => (await listPosts(asAgent, { instagramAccountId: null, statuses: [], page: 0, range: range(from, to) })).posts.map((p) => p.id);
      expect(await ids(at(0), at(24 * 60 * MINUTE))).toEqual([last.id, first.id]);
      expect(await ids(at(-24 * 60 * MINUTE), at(0))).toEqual([before.id]);
      // Published an hour after its planned time: it belongs to the day it went live.
      const late = await picture();
      await age(late.id, 'scheduled_at', 50 * MINUTE);
      await step(late.id);
      expect(await ids(inMs(-MINUTE), inMs(MINUTE))).toEqual([late.id]);
      expect(await listPosts(asAgent, { instagramAccountId: null, statuses: [], page: 0, range: range(at(0), at(MINUTE)) })).toMatchObject({ pageSize: 100, total: 1 });
      expect((await listPosts(asB, { instagramAccountId: null, statuses: [], page: 0, range: range(inMs(-MINUTE), at(MINUTE)) })).total).toBe(0);
    });
  });

  it('queues one job per workspace with due posts, and nothing while Instagram is off', async () => {
    await picture();
    const now = Date.now();
    await scheduleInstagramPosts(now);
    await scheduleInstagramPosts(now);
    const jobs = await db.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='instagram.posts_due' AND dedupe_key=$2", [A, `ig-posts:${A}:${Math.floor(now / 30_000)}`]);
    expect(jobs.rows[0].n).toBe(1);
    vi.stubEnv('INSTAGRAM_ENABLED', '');
    expect(await scheduleInstagramPosts(now + 60_000)).toBe(0);
    expect(await runPostsDue(A)).toBe(0);
  });
});
