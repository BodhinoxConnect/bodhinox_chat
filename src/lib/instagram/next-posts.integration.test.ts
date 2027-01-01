// Backlog 270 on a real PostgreSQL: the line for the next posts. Meta is a mocked fetch; everything else is real.
// Proves one post per automation and one automation per post (two workers at once, a repeated webhook and job, a comment that
// comes before the poll), pausing, resuming and deleting in the line, two Instagram accounts, workspaces kept apart, the posts
// settled before the switch, and that with the switch off the rule of before decides.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { previewCatchup } from './comment-catchup';
import { assignNextPosts, nextPostStatus, resetNextPostScheduleForTests, scheduleNextPostPolls } from './next-posts';
import { handlePrivateReplyJob } from './private-reply';
import { processInstagramWebhookJob } from './process-webhook';
import { persistInstagramWebhook } from './webhook';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', IG_COMMENT_SELLING_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const asViewer = { accountId: A, userId: userA, role: 'viewer' as const };
const seed = String(Date.now()).slice(-9);
const user1 = `91${seed}`, user2 = `92${seed}`, userOfB = `93${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
let owner: pg.Client, app: pg.Client, worker: pg.Client;
let ig1 = '', ig2 = '', igB = '';
const receipts: string[] = [];
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;
/** Minutes before now, as a time Instagram or the form would write. */
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
  { node_key: 'pr', node_type: 'ig_private_reply', config: { text: 'Here is the link', next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];
const waits = (minutesAgo: number, more: object = {}) => ({ post_scope: 'next', next_after: ago(minutesAgo), ...more });

async function addFlow(trigger: object, o: { extra?: object[]; nodes?: object[]; live?: boolean; status?: string; account?: string; created?: string; published?: string; changed?: string } = {}): Promise<string> {
  const account = o.account ?? A, by = account === A ? userA : userB, extra = JSON.stringify([...(o.extra ?? []).map((c) => ({ trigger_type: 'ig_comment', config: c })),
    ...(o.live ? [{ trigger_type: 'ig_live_comment', config: { keywords: [], match_mode: 'contains' } }] : [])]);
  const id = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,extra_triggers,entry_node_id,channel_scope,created_at)
    VALUES($1,$2,'Next post flow','ig_comment',$3,$4,'start','instagram',$5) RETURNING id::text AS id`, [account, by, trigger, extra, o.created ?? ago(600)])).rows[0].id as string;
  const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,fallback_policy,channel_scope,nodes,published_by,published_at)
    VALUES($1,$2,1,'ig_comment',$3,$4,'start','{}'::jsonb,'instagram',$5,$6,$7) RETURNING id::text AS id`, [account, id, trigger, extra, JSON.stringify(o.nodes ?? NODES), by, o.published ?? o.created ?? ago(600)])).rows[0].id as string;
  // Without the trigger that sets updated_at to now.
  await owner.query('BEGIN; SET LOCAL session_replication_role = replica');
  await owner.query('UPDATE flows SET status=$1, published_version_id=$2, updated_at=$4 WHERE id=$3', [o.status ?? 'active', version, id, o.changed ?? o.created ?? ago(600)]);
  await owner.query('COMMIT');
  return id;
}
const setStatus = (id: string, status: string) => owner.query('UPDATE flows SET status=$2 WHERE id=$1', [id, status]);

/** Each account's posts as Instagram lists them. */
const media = new Map<string, { id: string; timestamp: string }[]>();
const publish = (igUser: string, minutesAgo: number): string => {
  const id = next('17');
  media.set(igUser, [{ id, timestamp: ago(minutesAgo) }, ...(media.get(igUser) ?? [])]);
  return id;
};
let mediaCalls: string[] = [];
let refuse = '', down = '', limited = '';
let hold: Promise<void> | null = null;
const fetchMock = vi.fn(async (input: string | URL) => {
  const url = new URL(String(input)), from = url.pathname.split('/').at(-2) ?? '';
  if (url.pathname.endsWith('/comments')) return Response.json({ data: [] });
  if (url.pathname.endsWith('/messages')) return Response.json({ message_id: `mid.${randomUUID()}` });
  if (url.pathname.endsWith('/media')) {
    mediaCalls.push(from);
    // Pages of 50, as Instagram does it.
    const all = [...(media.get(from) ?? [])].sort((a, b) => b.timestamp.localeCompare(a.timestamp)), at = Number(url.searchParams.get('after') ?? 0), more = at + 50 < all.length;
    const list = all.slice(at, at + 50).map((m) => ({ ...m, permalink: `https://www.instagram.com/p/c${m.id}/` }));
    await hold;
    if (from === down) return Response.json({ error: { message: 'down', code: 2 } }, { status: 500 });
    if (from === limited) return Response.json({ error: { message: 'limit', code: 4 } }, { status: 403 });
    return from === refuse ? Response.json({ error: { message: 'no', code: 10 } }, { status: 403 })
      : Response.json({ data: list, ...(more ? { paging: { cursors: { after: String(at + 50) }, next: 'https://graph.example.test/next' } } : {}) });
  }
  const id = url.pathname.split('/').at(-1) ?? '', of = [...media].find(([, list]) => list.some((m) => m.id === id))?.[0];
  return of ? Response.json({ id, owner: { id: of }, permalink: `https://www.instagram.com/p/c${id}/` }) : Response.json({ error: { message: 'unexpected', code: 100 } }, { status: 404 });
});
const postOf = async (flowId: string) => (await owner.query('SELECT media_id FROM instagram_next_post_bindings WHERE flow_id=$1', [flowId])).rows.map((r) => r.media_id as string);
const places = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await nextPostStatus(asViewer, id))[0]?.place));

/** A comment by a new person, through the webhook and its job. The flow whose run took it, or null. */
async function comment(igUser: string, mediaId: string, o: { twice?: boolean; text?: string; live?: boolean; connects?: boolean } = {}): Promise<string | null> {
  const commentId = next('18'), person = next('7');
  const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now(), changes: [{ field: o.live ? 'live_comments' : 'comments', value: { id: commentId, text: o.text ?? 'hi', media: { id: mediaId }, from: { id: person } } }] }] };
  for (let i = 0; i < (o.twice ? 2 : 1); i++) {
    const receiptId = await persistInstagramWebhook(JSON.stringify(i ? { ...body, again: i } : body), body);
    receipts.push(receiptId);
    await processInstagramWebhookJob({ receiptId });
  }
  const jobs = (await owner.query(`SELECT j.tenant_id::text AS account, j.payload FROM instagram_comment_events e JOIN jobs j ON j.dedupe_key='igpr:' || e.id::text WHERE e.comment_id=$1`, [commentId])).rows;
  expect(jobs.length).toBeLessThanOrEqual(1);
  for (const job of jobs) {
    const run = () => withJobScope({ accountId: job.account, role: 'owner' }, () => handlePrivateReplyJob(job.account, job.payload));
    await run();
    if (o.twice) await run();
  }
  const runs = (await owner.query(`SELECT r.flow_id::text AS flow FROM flow_runs r WHERE r.vars->>'ig_comment_id'=$1 ORDER BY r.started_at`, [commentId])).rows;
  expect(runs.length).toBeLessThanOrEqual(o.connects ? 2 : 1);
  return runs[0]?.flow ?? null;
}
const asRole = async <T>(client: pg.Client, accountId: string, work: () => Promise<T>): Promise<T> => {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.account_id',$1,true)", [accountId]);
    return await work();
  } finally { await client.query('ROLLBACK'); }
};
const listed = async () => (await worker.query('SELECT account_id::text AS id FROM crm_instagram_next_post_accounts()')).rows.map((r) => r.id as string).filter((id) => id === A || id === B).sort();

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('the line for the next posts on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    if ((await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`)[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    app = new pg.Client({ connectionString: appUrl });
    worker = new pg.Client({ connectionString: workerUrl });
    await app.connect();
    await worker.connect();
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Next post test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Line A',$2),($3,'Line B',$4)", [A, userA, B, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, userA, B, userB]);
    const addAccount = async (account: string, by: string, igUser: string) => (await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text AS id`, [account, igUser, encrypt('test-only-ig-token'), SCOPES, by])).rows[0].id as string;
    ig1 = await addAccount(A, userA, user1);
    ig2 = await addAccount(A, userA, user2);
    igB = await addAccount(B, userB, userOfB);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await owner.query('DELETE FROM flows WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM instagram_next_post_bindings WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    media.clear();
    mediaCalls = [];
    refuse = down = limited = '';
    resetNextPostScheduleForTests();
    hold = null;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
      await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await app?.end();
    await worker?.end();
    await disconnectDatabases();
  });

  it('two workers at once give each post to one automation, oldest first, and a second look gives nothing more', async () => {
    const second = await addFlow(waits(50)), first = await addFlow(waits(60)), third = await addFlow(waits(40));
    expect(await places(first, second, third)).toEqual([1, 2, 3]);
    const p1 = publish(user1, 30), p2 = publish(user1, 20);
    // Both read Meta before either writes.
    let go = () => {};
    hold = new Promise<void>((resolve) => { go = resolve; });
    const both = Promise.all([assignNextPosts(A), assignNextPosts(A)]);
    await vi.waitFor(() => expect(mediaCalls.length).toBeGreaterThanOrEqual(2));
    go();
    expect((await both).reduce((sum, r) => sum + r.bound, 0)).toBe(2);
    expect([await postOf(first), await postOf(second), await postOf(third)]).toEqual([[p1], [p2], []]);
    expect(await assignNextPosts(A)).toEqual({ waiting: 1, bound: 0 });
    expect(await places(first, second, third)).toEqual([null, null, 1]);
    expect(await nextPostStatus(asViewer, first)).toMatchObject([{ place: null, post: { permalink: `https://www.instagram.com/p/c${p1}/`, boundAt: expect.any(String) } }]);
  });

  it('a comment before the poll gives out the posts first; a repeated webhook and job start one run', async () => {
    // The first in line wants a word the comment does not have: it still takes its post, and the next one does not get it.
    const first = await addFlow(waits(60, { include_keywords: ['price'], include_mode: 'contains' })), second = await addFlow(waits(50));
    const p1 = publish(user1, 30), p2 = publish(user1, 20), old = publish(user1, 90);
    expect(await comment(user1, p1)).toBeNull();
    expect([await postOf(first), await postOf(second)]).toEqual([[p1], [p2]]);
    expect(await comment(user1, p2, { twice: true })).toBe(second);
    expect(await comment(user1, p1, { twice: true, text: 'price?' })).toBe(first);
    expect(await comment(user1, p2)).toBe(second);
    expect(await comment(user1, p1)).toBeNull();
    expect(await comment(user1, old)).toBeNull();
    // Both have their post: nothing asks Meta for the list any more.
    mediaCalls = [];
    expect(await comment(user1, publish(user1, 5), { text: 'price' })).toBeNull();
    expect(mediaCalls).toEqual([]);
  });

  it('pausing closes the gap and resuming gives the old place back; a deleted automation’s post is not given again', async () => {
    const a = await addFlow(waits(60)), b = await addFlow(waits(50)), c = await addFlow(waits(40));
    await setStatus(a, 'paused');
    expect(await places(a, b, c)).toEqual([null, 1, 2]);
    await setStatus(a, 'active');
    expect(await places(a, b, c)).toEqual([1, 2, 3]);
    await setStatus(a, 'paused');
    const p1 = publish(user1, 30);
    await assignNextPosts(A);
    expect([await postOf(a), await postOf(b), await postOf(c)]).toEqual([[], [p1], []]);
    await owner.query('DELETE FROM flows WHERE id=$1', [b]);
    await setStatus(a, 'active');
    expect(await assignNextPosts(A)).toEqual({ waiting: 2, bound: 0 });
    expect((await owner.query('SELECT flow_id, media_id FROM instagram_next_post_bindings WHERE account_id=$1', [A])).rows).toEqual([{ flow_id: null, media_id: p1 }]);
    const p2 = publish(user1, 20);
    await assignNextPosts(A);
    expect([await postOf(a), await postOf(c)]).toEqual([[p2], []]);
    // Paused with its post: it keeps it.
    await setStatus(a, 'paused');
    const p3 = publish(user1, 10);
    await assignNextPosts(A);
    expect([await postOf(a), await postOf(c)]).toEqual([[p2], [p3]]);
  });

  it('keeps two Instagram accounts apart, and one Instagram refuses holds up only itself', async () => {
    const on1 = await addFlow(waits(60, { instagram_account_id: ig1 })), on2 = await addFlow(waits(50, { instagram_account_id: ig2 })), any = await addFlow(waits(40));
    expect(await places(on1, on2, any)).toEqual([1, 1, 3]);
    const p2 = publish(user2, 30);
    refuse = user1;
    await assignNextPosts(A);
    expect([await postOf(on1), await postOf(on2), await postOf(any)]).toEqual([[], [p2], []]);
    refuse = '';
    const p3 = publish(user2, 20), p1 = publish(user1, 10);
    expect(await comment(user1, p1)).toBe(on1);
    // A comment reads only the posts of its own account.
    expect([await postOf(on1), await postOf(any)]).toEqual([[p1], []]);
    expect(await comment(user2, p3)).toBe(any);
    expect(await postOf(any)).toEqual([p3]);
  });

  it('an outage of one account never holds up a comment on another; on its own account the job tries again', async () => {
    const on1 = await addFlow(waits(60, { instagram_account_id: ig1 })), on2 = await addFlow(waits(50, { instagram_account_id: ig2 }));
    const p1 = publish(user1, 30), p2 = publish(user2, 30);
    down = user1;
    mediaCalls = [];
    expect(await comment(user2, p2)).toBe(on2);
    expect(mediaCalls).toEqual([user2]);
    expect(await assignNextPosts(A)).toEqual({ waiting: 1, bound: 0 });
    await expect(comment(user1, p1)).rejects.toThrow();
    down = '';
    // Meta's own limit too: the comment waits for the next try and is not settled as nobody's.
    limited = user1;
    await expect(comment(user1, p1)).rejects.toThrow();
    expect((await owner.query("SELECT DISTINCT private_reply_status AS s FROM instagram_comment_events WHERE account_id=$1 AND media_id=$2", [A, p1])).rows).toEqual([{ s: 'queued' }]);
    expect(await assignNextPosts(A)).toEqual({ waiting: 1, bound: 0 });
    limited = '';
    expect(await comment(user1, p1)).toBe(on1);
  });

  it('a copy with an older choice waits from its own start, behind those already in line', async () => {
    const copy = await addFlow(waits(60), { created: ago(15) }), other = await addFlow(waits(20));
    expect(await places(other, copy)).toEqual([1, 2]);
    const p1 = publish(user1, 10), p2 = publish(user1, 5);
    await assignNextPosts(A);
    expect([await postOf(other), await postOf(copy)]).toEqual([[p1], [p2]]);
  });

  it('reads back to the choice page by page; a wait older than the last page read gets no wrong post', async () => {
    const list = Array.from({ length: 120 }, (_, i) => ({ id: next('17'), timestamp: ago(i + 10) }));
    media.set(user1, list);
    const old = await addFlow(waits(200));
    await assignNextPosts(A);
    expect(await postOf(old)).toEqual([list[119].id]);
    mediaCalls = mediaCalls.filter((from) => from === user1);
    expect(mediaCalls).toHaveLength(3);

    media.set(user1, Array.from({ length: 401 }, (_, i) => ({ id: next('17'), timestamp: ago(i + 10) })));
    const far = await addFlow(waits(590)), near = await addFlow(waits(30.5));
    mediaCalls = [];
    expect(await assignNextPosts(A)).toEqual({ waiting: 2, bound: 1 });
    expect(mediaCalls.filter((from) => from === user1)).toHaveLength(8);
    expect([await postOf(far), await postOf(near)]).toEqual([[], [media.get(user1)![20].id]]);
    // Known from now on: that account is not read again for it, the other one still is.
    mediaCalls = [];
    expect(await assignNextPosts(A)).toEqual({ waiting: 1, bound: 0 });
    expect(mediaCalls).toEqual([user2]);
  });

  it('too far back on one Instagram account, one that listens on all of them still gets a post of another', async () => {
    media.set(user1, Array.from({ length: 401 }, (_, i) => ({ id: next('17'), timestamp: ago(i + 10) })));
    const any = await addFlow(waits(590));
    expect(await assignNextPosts(A)).toEqual({ waiting: 1, bound: 0 });
    mediaCalls = [];
    const p2 = publish(user2, 5);
    expect(await comment(user2, p2)).toBe(any);
    expect(await postOf(any)).toEqual([p2]);
    // The account with too many posts is not read again for it.
    expect(mediaCalls).toEqual([user2]);
  });

  it('a Connect flow step settles nothing: the next flow still waits for its own post', async () => {
    const waiting = await addFlow(waits(50, { include_keywords: ['blue'] }));
    const nodes = [NODES[0], { node_key: 'pr', node_type: 'connect_flow', config: { flow_id: waiting } }];
    await addFlow({ post_scope: 'any', include_keywords: ['red'] }, { nodes });
    await comment(user1, publish(user1, 90), { text: 'red', connects: true });
    expect((await owner.query('SELECT count(*)::int AS n FROM flow_runs WHERE flow_id=$1', [waiting])).rows[0].n).toBe(1);
    resetNextPostScheduleForTests();
    expect(await places(waiting)).toEqual([1]);
    const p1 = publish(user1, 10);
    expect(await comment(user1, p1, { text: 'blue' })).toBe(waiting);
    expect(await postOf(waiting)).toEqual([p1]);
  });

  it('settled before the switch is found behind the first 2,000 runs, and kept; a look that found nothing goes on from there', async () => {
    const filler = await addFlow({ post_scope: 'any' }, { status: 'paused' });
    const settled = await addFlow(waits(60)), open = await addFlow(waits(50));
    const addRuns = (flow: string, mediaId: string | null, at: string, count = 1) => owner.query(`INSERT INTO flow_runs(account_id,flow_id,user_id,status,vars,flow_version_id,started_at)
      SELECT $1,$2,$3,'completed',$4,(SELECT published_version_id FROM flows WHERE id=$2),$5::timestamptz + i * interval '1 millisecond' FROM generate_series(1,$6::int) i`,
    [A, flow, userA, JSON.stringify(mediaId ? { ig_media_id: mediaId } : {}), at, count]);
    const p1 = publish(user1, 30), p2 = publish(user1, 20);
    await addRuns(filler, null, ago(48), 2001);
    await addRuns(settled, p1, ago(29));
    const state = async () => [(await nextPostStatus(asViewer, settled))[0].post?.mediaId, ...await places(open)];
    expect(await state()).toEqual([p1, 1]);

    // From before both looks: a second look would find it only by reading everything again.
    const early = ago(40);
    await addRuns(open, p2, early);
    await addRuns(settled, p2, early);
    const real = Date.now(), clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(real + 11 * 60_000);
    expect(await state()).toEqual([p1, 1]);
    // A run of an older worker, without the switch, after the last look.
    await owner.query('DELETE FROM flow_runs WHERE flow_id=$1', [open]);
    await addRuns(open, p2, new Date(real + 5 * 60_000).toISOString());
    clock.mockReturnValue(real + 22 * 60_000);
    expect(await state()).toEqual([p1, null]);
    expect((await nextPostStatus(asViewer, open))[0].post?.mediaId).toBe(p2);
    await owner.query('DELETE FROM flow_runs WHERE flow_id=ANY($1::uuid[])', [[filler, settled, open]]);
  });

  it('a copy with an older choice, or a trigger that can start nothing now, takes no post; two in one flow each get one', async () => {
    const copy = await addFlow(waits(60), { created: ago(15) });
    const off = await addFlow(waits(55, { include_keywords: ['price'], include_mode: 'word' }));
    const two = await addFlow(waits(50), { extra: [waits(45, { include_keywords: ['blue'] })] });
    const p1 = publish(user1, 30), p2 = publish(user1, 20), p3 = publish(user1, 10);
    await assignNextPosts(A);
    expect([await postOf(copy), await postOf(off), (await postOf(two)).sort()]).toEqual([[p3], [], [p1, p2].sort()]);
    expect(await comment(user1, p2, { text: 'blue' })).toBe(two);
    expect(await comment(user1, p2, { text: 'red' })).toBeNull();
  });

  it('automations settled before the switch keep their post, also one another trigger settled; tests of a draft settle nothing', async () => {
    vi.stubEnv('IG_COMMENT_SELLING_ENABLED', '');
    const p1 = publish(user1, 30), p2 = publish(user1, 20);
    const first = await addFlow(waits(60)), alsoAny = await addFlow({ post_scope: 'any', include_keywords: ['zzz'] }, { extra: [waits(55)] }), second = await addFlow(waits(50));
    // As today: the first post is the next post of all of them, and only the first gets the comment.
    expect(await comment(user1, p1)).toBe(first);
    expect(await comment(user1, p2)).toBeNull();
    expect(await comment(user1, p2, { text: 'zzz' })).toBe(alsoAny);
    // A test of the draft before it was published, and carried on by the published version.
    const test = await addFlow(waits(45), { published: ago(1) });
    const version = (await owner.query('SELECT published_version_id AS id FROM flows WHERE id=$1', [test])).rows[0].id;
    await owner.query("INSERT INTO flow_runs(account_id,flow_id,user_id,status,vars,flow_version_id,started_at) VALUES($1,$2,$3,'completed',$4,$5,$6)",
      [A, test, userA, JSON.stringify({ ig_media_id: p1 }), version, ago(5)]);

    vi.stubEnv('IG_COMMENT_SELLING_ENABLED', 'true');
    expect(await nextPostStatus(asViewer, first)).toMatchObject([{ place: null, post: { boundAt: null, permalink: `https://www.instagram.com/p/c${p1}/`, mediaId: p1, instagramAccountId: ig1 } }]);
    expect(await places(alsoAny, second, test)).toEqual([null, 1, 2]);
    expect(await comment(user1, p1)).toBe(first);
    expect([await postOf(first), await postOf(alsoAny), await postOf(second), await postOf(test)]).toEqual([[], [], [], []]);
    expect(await comment(user1, p2)).toBe(alsoAny);
    // Its post is not given to the next one either.
    expect([await postOf(alsoAny), await postOf(second)]).toEqual([[], []]);
    const { runId } = await previewCatchup({ accountId: A, userId: userA, role: 'owner' }, first, {});
    expect((await owner.query('SELECT media_ids FROM instagram_comment_catchup_runs WHERE id=$1', [runId])).rows[0].media_ids).toEqual([p1]);
  });

  it('next post and Live in one automation: settled long ago it keeps its post after 60 newer ones; with the switch on a Live settles nothing', async () => {
    vi.stubEnv('IG_COMMENT_SELLING_ENABLED', '');
    const old = await addFlow(waits(60 * 24 * 90), { live: true, created: ago(60 * 24 * 91) });
    const p1 = publish(user1, 60 * 24 * 89);
    expect(await comment(user1, p1)).toBe(old);
    const live = publish(user1, 60 * 24 * 80);
    media.set(user1, media.get(user1)!.filter((m) => m.id !== live)); // Instagram does not list a broadcast among the posts.
    expect(await comment(user1, live, { live: true })).toBe(old);
    for (let i = 0; i < 60; i++) publish(user1, 60 * 24 * (70 - i));

    vi.stubEnv('IG_COMMENT_SELLING_ENABLED', 'true');
    expect(await assignNextPosts(A)).toEqual({ waiting: 0, bound: 0 });
    expect(await nextPostStatus(asViewer, old)).toMatchObject([{ place: null, post: { boundAt: null, mediaId: p1, permalink: `https://www.instagram.com/p/c${p1}/` } }]);
    expect(await comment(user1, p1)).toBe(old);
    expect(await postOf(old)).toEqual([]);

    await setStatus(old, 'paused');
    const both = await addFlow(waits(50), { live: true });
    expect(await comment(user1, next('17'), { live: true })).toBe(both);
    resetNextPostScheduleForTests();
    expect(await places(both)).toEqual([1]);
    const p2 = publish(user1, 10);
    expect(await comment(user1, p2)).toBe(both);
    expect(await postOf(both)).toEqual([p2]);
  });

  it('with the switch off it is as before: the first comment settles it, two take the same post, and nothing is written', async () => {
    vi.stubEnv('IG_COMMENT_SELLING_ENABLED', '');
    const a = await addFlow(waits(60)), b = await addFlow(waits(50));
    const p1 = publish(user1, 30), p2 = publish(user1, 20);
    expect(await comment(user1, p2)).toBeNull();
    expect(await comment(user1, p1)).toBe(a);
    await setStatus(a, 'paused');
    expect(await comment(user1, p1)).toBe(b);
    expect(await assignNextPosts(A)).toEqual({ waiting: 0, bound: 0 });
    resetNextPostScheduleForTests();
    expect(await scheduleNextPostPolls()).toBe(0);
    await expect(nextPostStatus(asViewer, a)).rejects.toMatchObject({ code: 'instagram_not_enabled' });
    expect([await postOf(a), await postOf(b)]).toEqual([[], []]);
  });

  it('keeps workspaces apart: posts, line, status and the table', async () => {
    const a = await addFlow(waits(60)), b = await addFlow(waits(50), { account: B });
    const pA = publish(user1, 30), pB = publish(userOfB, 30);
    await assignNextPosts(B);
    expect([await postOf(a), await postOf(b)]).toEqual([[], [pB]]);
    expect(mediaCalls).toEqual([userOfB]);
    await assignNextPosts(A);
    expect(await postOf(a)).toEqual([pA]);
    await expect(nextPostStatus({ accountId: B, userId: userB, role: 'owner' }, a)).rejects.toMatchObject({ code: 'not_found' });
    expect(await asRole(app, B, async () => (await app.query('SELECT media_id FROM instagram_next_post_bindings')).rows)).toEqual([{ media_id: pB }]);
    const insert = (client: pg.Client, account: string, flow: string, ig: string, id: string) => asRole(client, account, () => client.query(`INSERT INTO instagram_next_post_bindings(account_id,flow_id,next_after,instagram_account_id,media_id,media_published_at)
      VALUES($1,$2,now(),$3,$4,now())`, [A, flow, ig, id]));
    await expect(insert(app, A, a, ig1, '1')).rejects.toThrow(/permission denied/);
    await expect(insert(worker, B, a, ig1, '1')).rejects.toThrow(/row-level security/);
    await expect(insert(worker, A, a, igB, '1')).rejects.toThrow(/foreign key/);
    await expect(insert(worker, A, b, ig1, '1')).rejects.toThrow(/foreign key/);
    // The post is taken for good, also without the lock.
    await expect(insert(worker, A, a, ig1, pA)).rejects.toThrow(/media_key/);
    await expect(asRole(worker, A, () => worker.query('DELETE FROM instagram_next_post_bindings'))).rejects.toThrow(/permission denied/);
  });

  it('polls for 30 days from the choice or from going live, and reads the choice as a time', async () => {
    const day = 60 * 24, old = { account: B, created: ago(day * 60) };
    await addFlow(waits(day * 50), old);
    await addFlow({ post_scope: 'next', next_after: '2099-13-45T99:00:00Z' }, old);
    expect(await listed()).toEqual([]);
    // Chosen long ago, live since today.
    const resumed = await addFlow(waits(day * 50), { ...old, changed: ago(1) });
    expect(await listed()).toEqual([B]);
    await setStatus(resumed, 'paused');
    // The same moment, written without the milliseconds and in another time zone.
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
    const mine = await addFlow({ post_scope: 'next', next_after: new Date(at.getTime() + 19_800_000).toISOString().replace('.000Z', '+05:30') });
    expect(await listed()).toEqual([A]);
    publish(user1, 30);
    await assignNextPosts(A);
    expect(await postOf(mine)).toHaveLength(1);
    expect(await listed()).toEqual([]);
  });

  it('polls only a workspace with somebody in line in the last 30 days, once per two minutes', async () => {
    const a = await addFlow(waits(60));
    await addFlow(waits(60 * 24 * 31), { account: B, created: ago(60 * 24 * 32) });
    await addFlow({ post_scope: 'next', next_after: { nested: true } }, { account: B });
    expect(await listed()).toEqual([A]);
    await expect(app.query('SELECT * FROM crm_instagram_next_post_accounts()')).rejects.toThrow(/permission denied/);
    const now = Date.now();
    resetNextPostScheduleForTests();
    await scheduleNextPostPolls(now);
    expect(await scheduleNextPostPolls(now + 60_000)).toBe(0);
    resetNextPostScheduleForTests();
    await scheduleNextPostPolls(now);
    expect((await owner.query("SELECT count(*)::int AS n FROM jobs WHERE type='instagram.next_post_poll' AND tenant_id=$1", [A])).rows[0].n).toBe(1);
    publish(user1, 30);
    await assignNextPosts(A);
    expect(await postOf(a)).toHaveLength(1);
    expect(await listed()).toEqual([]);
  });

  it('"Run on recent comments" works on the post it got, and on no other', async () => {
    const a = await addFlow(waits(60));
    const asOwner = { accountId: A, userId: userA, role: 'owner' as const };
    await expect(previewCatchup(asOwner, a, {})).rejects.toMatchObject({ code: 'flow_not_eligible' });
    const p1 = publish(user1, 30), p2 = publish(user1, 20);
    await assignNextPosts(A);
    const { runId } = await previewCatchup(asOwner, a, {});
    expect((await owner.query('SELECT media_ids FROM instagram_comment_catchup_runs WHERE id=$1', [runId])).rows[0].media_ids).toEqual([p1]);
    await expect(previewCatchup(asOwner, a, { media_ids: [p2] })).rejects.toMatchObject({ code: 'invalid_request' });
  });
});
