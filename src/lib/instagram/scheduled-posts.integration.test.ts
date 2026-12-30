// v3.3-d on a real PostgreSQL with a fake Meta (a stubbed fetch): creating, changing and publishing Instagram posts. Proves above all
// that one attempt makes one publish call, whatever happened to its answer; that two workers, a change and a cancel meet in the row
// lock; that an unclear answer is settled from the container or shown to a person; and that nothing leaves its workspace or account.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { changePost, createPost, getPost, getPostFile, listPosts, type PostCreateInput, type PostView } from './posts';
import { resolvePost, runPostsDue, runPostStep, scheduleInstagramPosts } from './scheduled-posts';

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
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_content_publish'];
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
  if (path[1] === 'content_publishing_limit') return json(200, { data: [{ quota_usage: meta.limit.used, config: { quota_total: meta.limit.total } }] });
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
    Object.assign(meta, { containers: new Map(), live: [], made: [], publishes: [], publish: 'ok', newContainer: 'FINISHED', createFails: null, limit: { used: 1, total: 50 }, blind: false, onPublish: null, onCreate: null, onRead: null, refusedWith: [400, 100], forgotten: null });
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
