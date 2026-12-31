// v2.4-d on a real PostgreSQL: caption codes. Meta is a mocked fetch; everything else is real.
// Proves a waiting trigger binds once (also with two polls in parallel), tenancy (RLS, the worker's WITH CHECK), the
// grants (the app only reads; only the worker inserts), the cascade, crm_instagram_caption_code_accounts(), and the
// webhook: a comment on the bound post starts the caption-code flow, other posts and the switch off do not. A binding
// is keyed by its code, so it keeps matching when the trigger's position moves on republish; and the v2.4-a catch-up
// answers a comment made in the gap between the post going live and the binding.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { listCaptionCodeBindings, runCaptionCodePoll } from './caption-codes';
import { handleCommentCatchupJob, previewCatchup, startCatchup } from './comment-catchup';
import { persistInstagramWebhook } from './webhook';
import { processInstagramWebhookJob } from './process-webhook';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', IG_CAPTION_CODE_ENABLED: 'true', IG_COMMENT_CATCHUP_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const A = randomUUID(), B = randomUUID(), C = randomUUID(), userA = randomUUID(), userB = randomUUID(), userC = randomUUID();
const seed = String(Date.now()).slice(-9);
const igUserA = `91${seed}`, igUserB = `92${seed}`, igUserC = `93${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const CODE_A = 'bx4k2p', CODE_B = 'bx7m3q';
const chosen = new Date(Date.now() - 60 * 60_000);
const at = (minutesAfterChosen: number) => new Date(chosen.getTime() + minutesAfterChosen * 60_000).toISOString();
let owner: pg.Client, app: pg.Client, worker: pg.Client;
let igA = '', igB = '', flowA = '', flowB = '';
/** The comment made before the binding (the gap the catch-up answers). */
let gap = { id: '', from: '', at: '' };
const receipts: string[] = [];
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;
const mediaA = { early: next('17'), first: next('17'), later: next('17') };
const mediaB = next('17');

const NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
  { node_key: 'pr', node_type: 'ig_private_reply', config: { text: 'Here is the link', next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];
const codeTrigger = (code: string) => ({ post_scope: 'caption_code', caption_code: code, code_after: chosen.toISOString() });

async function addFlow(account: string, user: string, trigger: unknown, extra: unknown[] = [], status = 'active'): Promise<string> {
  const flow = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,extra_triggers,entry_node_id,channel_scope)
    VALUES($1,$2,'Caption code flow','ig_comment',$3,$4,'start','instagram') RETURNING id::text AS id`,
  [account, user, trigger, JSON.stringify(extra)])).rows[0].id as string;
  if (status === 'draft') return flow;
  const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,
      entry_node_id,fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,1,'ig_comment',$3,$4,'start','{}'::jsonb,'instagram',$5,$6) RETURNING id::text AS id`,
  [account, flow, trigger, JSON.stringify(extra), JSON.stringify(NODES), user])).rows[0].id as string;
  await owner.query('UPDATE flows SET status=$1, published_version_id=$2 WHERE id=$3', [status, version, flow]);
  return flow;
}

const media = new Map<string, unknown[]>();
/** A post's comments as Graph lists them, keyed by media id (for the catch-up). */
const comments = new Map<string, unknown[]>();
const graphCalls: string[] = [];
const fetchMock = vi.fn(async (input: string | URL) => {
  const url = new URL(String(input));
  const user = url.pathname.split('/').at(-2) ?? '';
  if (url.pathname.endsWith('/comments')) return Response.json({ data: comments.get(user) ?? [] });
  if (url.pathname.endsWith('/media')) {
    graphCalls.push(user);
    return Response.json({ data: media.get(user) ?? [] });
  }
  // Catch-up checks each post's owner first (v2.4-a review fix): the account whose media list holds the post.
  if (url.searchParams.get('fields')?.includes('owner')) {
    const id = url.pathname.split('/').at(-1) ?? '';
    const ownerId = [...media.entries()].find(([, list]) => list.some((m) => (m as { id?: string }).id === id))?.[0];
    if (ownerId) return Response.json({ id, owner: { id: ownerId } });
  }
  return Response.json({ error: { message: 'unexpected', code: 100 } }, { status: 404 });
});
const caption = (code: string) => `Launching today! Comment LINK for details #${code} #sale`;

const accountsFn = async () => (await worker.query('SELECT account_id::text AS id FROM crm_instagram_caption_code_accounts()')).rows
  .map((r) => r.id as string).filter((id) => ([A, B, C] as string[]).includes(id)).sort();
const bindingsOf = async (flowId: string) => (await owner.query(
  'SELECT trigger_index, code, media_id, permalink, instagram_account_id::text AS ig FROM instagram_caption_code_bindings WHERE flow_id=$1', [flowId])).rows;
const asRole = async <T>(client: pg.Client, accountId: string, work: () => Promise<T>): Promise<T> => {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.account_id',$1,true)", [accountId]);
    return await work();
  } finally {
    await client.query('ROLLBACK');
  }
};

async function deliver(accountIgId: string, value: Record<string, unknown>): Promise<void> {
  const body = { object: 'instagram', entry: [{ id: accountIgId, time: Date.now(), changes: [{ field: 'comments', value }] }] };
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
const offered = async (commentId: string) => {
  const event = (await owner.query('SELECT id::text AS id FROM instagram_comment_events WHERE comment_id=$1', [commentId])).rows[0];
  if (!event) return null;
  // A catch-up run queues igpr:<event id>:catchup:<run id> (v2.4-a review fix); the live webhook igpr:<event id>.
  const job = (await owner.query(`SELECT payload FROM jobs WHERE type='instagram.private_reply'
    AND (dedupe_key=$1 OR dedupe_key LIKE $1 || ':catchup:%') ORDER BY created_at LIMIT 1`, [`igpr:${event.id}`])).rows[0];
  return ((job?.payload?.flows ?? []) as { flowId: string }[]).map((f) => f.flowId);
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram caption codes on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    app = new pg.Client({ connectionString: appUrl });
    worker = new pg.Client({ connectionString: workerUrl });
    await app.connect();
    await worker.connect();
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Caption code test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB, userC]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Codes A',$2),($3,'Codes B',$4),($5,'Codes C',$6)", [A, userA, B, userB, C, userC]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($5,$6,'owner')", [A, userA, B, userB, C, userC]);
    const addAccount = async (account: string, user: string, igUser: string, status = 'active') => (await owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id,status)
       VALUES($1,$2,'shop',$3,$4,$5,$6) RETURNING id::text AS id`, [account, igUser, encrypt('test-only-ig-token'), SCOPES, user, status])).rows[0].id as string;
    igA = await addAccount(A, userA, igUserA);
    igB = await addAccount(B, userB, igUserB);
    await addAccount(C, userC, igUserC, 'disconnected');
    flowA = await addFlow(A, userA, codeTrigger(CODE_A));
    flowB = await addFlow(B, userB, codeTrigger(CODE_B));
    // C has a waiting trigger but no live Instagram account: never listed.
    await addFlow(C, userC, codeTrigger('bx2222'));
    media.set(igUserA, [
      { id: mediaA.later, caption: caption(CODE_A), timestamp: at(40), permalink: `https://www.instagram.com/p/${mediaA.later}/` },
      { id: mediaA.first, caption: caption(CODE_A), timestamp: at(20), permalink: `https://www.instagram.com/p/${mediaA.first}/` },
      { id: mediaA.early, caption: caption(CODE_A), timestamp: at(-30), permalink: `https://www.instagram.com/p/${mediaA.early}/` },
      // A's code in B's caption elsewhere never matters: B's poll reads B's account only.
    ]);
    media.set(igUserB, [{ id: mediaB, caption: `${caption(CODE_B)} also #${CODE_A}`, timestamp: at(5), permalink: null }]);
  });
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    graphCalls.length = 0;
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B, C]]);
      if (receipts.length) {
        await owner.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
        await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      }
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B, C]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB, userC]]);
      await owner.end();
    }
    await app?.end();
    await worker?.end();
    await disconnectDatabases();
  });

  it('lists only workspaces with an unbound waiting trigger and a live account; the app cannot run the function', async () => {
    expect(await accountsFn()).toEqual([A, B].sort());
    await expect(app.query('SELECT * FROM crm_instagram_caption_code_accounts()')).rejects.toThrow(/permission denied/);
  });

  it('a malformed trigger in another workspace does not break the function', async () => {
    const bad = await addFlow(A, userA, { post_scope: 'caption_code', caption_code: { nested: true } },
      ['not an object', 7, { trigger_type: 'ig_comment', config: 'x' }, { trigger_type: 'ig_comment', config: { post_scope: 'caption_code', caption_code: 12 } }]);
    expect(await accountsFn()).toEqual([A, B].sort());
    await owner.query('DELETE FROM flows WHERE id=$1', [bad]);
  });

  it('stops listing a workspace whose only waiting code is older than 30 days', async () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString();
    const expired = await addFlow(C, userC, { post_scope: 'caption_code', caption_code: 'bx3131', code_after: old });
    await owner.query("UPDATE instagram_accounts SET status='active' WHERE account_id=$1", [C]);
    try {
      // C's other flow still waits (a fresh code), so it is listed; with only the expired one it is not.
      expect(await accountsFn()).toEqual([A, B, C].sort());
      await owner.query('DELETE FROM flows WHERE account_id=$1 AND id<>$2', [C, expired]);
      expect(await accountsFn()).toEqual([A, B].sort());
    } finally {
      await owner.query("UPDATE instagram_accounts SET status='disconnected' WHERE account_id=$1", [C]);
    }
  });

  it('a comment before the binding starts nothing from the caption-code flow', async () => {
    gap = { id: next('18'), from: next('7'), at: new Date(Date.now() - 5 * 60_000).toISOString() };
    await deliver(igUserA, { id: gap.id, text: 'link', media: { id: mediaA.first }, from: { id: gap.from } });
    expect(await offered(gap.id) ?? []).not.toContain(flowA);
  });

  it('binds A to the oldest matching post exactly once, even with two polls in parallel', async () => {
    const results = await Promise.all([runCaptionCodePoll(A), runCaptionCodePoll(A)]);
    expect(results.reduce((sum, r) => sum + r.bound, 0)).toBe(1);
    expect(await bindingsOf(flowA)).toEqual([{ trigger_index: 0, code: CODE_A, media_id: mediaA.first,
      permalink: `https://www.instagram.com/p/${mediaA.first}/`, ig: igA }]);
    expect(graphCalls.every((u) => u === igUserA)).toBe(true);
    // Bound: a second poll has nothing waiting and calls nothing; the function no longer lists A.
    graphCalls.length = 0;
    expect(await runCaptionCodePoll(A)).toEqual({ bound: 0 });
    expect(graphCalls).toEqual([]);
    expect(await accountsFn()).toEqual([B]);
    // No caption is stored anywhere in the row.
    expect(JSON.stringify(await bindingsOf(flowA))).not.toContain('Launching');
    expect(await listCaptionCodeBindings({ accountId: A, userId: userA, role: 'viewer' }, flowA)).toEqual([
      { triggerIndex: 0, code: CODE_A, mediaId: mediaA.first, permalink: `https://www.instagram.com/p/${mediaA.first}/`, boundAt: expect.any(String) }]);
  });

  it('keeps workspaces apart: B binds only its own flow and cannot read A\'s binding', async () => {
    expect(await runCaptionCodePoll(B)).toEqual({ bound: 1 });
    expect(graphCalls).toEqual([igUserB]);
    expect(await bindingsOf(flowB)).toEqual([{ trigger_index: 0, code: CODE_B, media_id: mediaB, permalink: null, ig: igB }]);
    expect(await bindingsOf(flowA)).toHaveLength(1);
    const seen = await asRole(app, B, async () => (await app.query('SELECT flow_id::text AS f FROM instagram_caption_code_bindings')).rows);
    expect(seen.map((r) => r.f)).toEqual([flowB]);
    await expect(listCaptionCodeBindings({ accountId: B, userId: userB, role: 'owner' }, flowA)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('only the worker inserts, and only for its own workspace', async () => {
    await expect(asRole(app, A, () => app.query(`INSERT INTO instagram_caption_code_bindings(account_id,flow_id,trigger_index,code,instagram_account_id,media_id)
      VALUES($1,$2,1,'bx9999',$3,'123')`, [A, flowA, igA]))).rejects.toThrow(/permission denied/);
    await expect(asRole(app, A, () => app.query("UPDATE instagram_caption_code_bindings SET media_id='1'"))).rejects.toThrow(/permission denied/);
    await expect(asRole(app, A, () => app.query('DELETE FROM instagram_caption_code_bindings'))).rejects.toThrow(/permission denied/);
    await expect(asRole(worker, B, () => worker.query(`INSERT INTO instagram_caption_code_bindings(account_id,flow_id,trigger_index,code,instagram_account_id,media_id)
      VALUES($1,$2,1,'bx9999',$3,'123')`, [A, flowA, igA]))).rejects.toThrow(/row-level security/);
    await expect(asRole(worker, A, () => worker.query("UPDATE instagram_caption_code_bindings SET media_id='1'"))).rejects.toThrow(/permission denied/);
  });

  it('a comment on the bound post starts the flow; another post does not; B\'s binding never makes A\'s flow match', async () => {
    const onBound = next('18');
    await deliver(igUserA, { id: onBound, text: 'link', media: { id: mediaA.first }, from: { id: next('7') } });
    expect(await offered(onBound)).toEqual([flowA]);
    const other = next('18');
    await deliver(igUserA, { id: other, text: 'link', media: { id: mediaA.later }, from: { id: next('7') } });
    expect(await offered(other) ?? []).not.toContain(flowA);
    // B's post id on A's account: A's flow is bound to its own post only.
    const crossed = next('18');
    await deliver(igUserA, { id: crossed, text: 'link', media: { id: mediaB }, from: { id: next('7') } });
    expect(await offered(crossed) ?? []).not.toContain(flowA);
  });

  it('catches up the comment made before the binding, on the bound post, exactly once', async () => {
    comments.set(mediaA.first, [{ id: gap.id, text: 'link', timestamp: gap.at, from: { id: gap.from, username: 'fan' }, username: 'fan',
      hidden: false, like_count: 0 }]);
    const asOwner = { accountId: A, userId: userA, role: 'owner' as const };
    const preview = await previewCatchup(asOwner, flowA, {});
    expect(preview).toMatchObject({ total: 1 });
    expect((await owner.query('SELECT media_ids, instagram_account_id::text AS ig FROM instagram_comment_catchup_runs WHERE id=$1',
      [preview.runId])).rows[0]).toEqual({ media_ids: [mediaA.first], ig: igA });
    await startCatchup(asOwner, flowA, preview.runId);
    await handleCommentCatchupJob(A, { accountId: A, runId: preview.runId });
    expect(await offered(gap.id)).toEqual([flowA]);
    expect((await previewCatchup(asOwner, flowA, {})).total).toBe(0);
    // A post the code is not bound to cannot be caught up through this flow.
    await expect(previewCatchup(asOwner, flowA, { media_ids: [mediaA.later] })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('keeps matching when the trigger moves to another position on republish', async () => {
    const extra = (code: string) => [{ trigger_type: 'ig_comment', config: { post_scope: 'specific', media_ids: ['1'] } },
      { trigger_type: 'ig_comment', config: codeTrigger(code) }];
    const moved = await addFlow(A, userA, { post_scope: 'specific', media_ids: ['2'] }, extra('bx8888'));
    const post = next('17');
    media.set(igUserA, [...(media.get(igUserA) ?? []), { id: post, caption: '#bx8888', timestamp: at(30), permalink: null }]);
    expect(await runCaptionCodePoll(A)).toEqual({ bound: 1 });
    expect(await bindingsOf(moved)).toMatchObject([{ trigger_index: 2, code: 'bx8888', media_id: post }]);
    // Republished without the earlier extra trigger: the code trigger is now index 1.
    const [code] = extra('bx8888').slice(1);
    const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,
        entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,2,'ig_comment',$3,$4,'start','{}'::jsonb,'instagram',$5,$6) RETURNING id::text AS id`,
    [A, moved, { post_scope: 'specific', media_ids: ['2'] }, JSON.stringify([code]), JSON.stringify(NODES), userA])).rows[0].id as string;
    await owner.query('UPDATE flows SET published_version_id=$1 WHERE id=$2', [version, moved]);
    // Still bound: not listed, nothing re-bound, and a comment on the post still starts the flow.
    expect(await accountsFn()).toEqual([]);
    graphCalls.length = 0;
    expect(await runCaptionCodePoll(A)).toEqual({ bound: 0 });
    expect(graphCalls).toEqual([]);
    const commentId = next('18');
    await deliver(igUserA, { id: commentId, text: 'hi', media: { id: post }, from: { id: next('7') } });
    expect(await offered(commentId)).toContain(moved);
    await owner.query('DELETE FROM flows WHERE id=$1', [moved]);
  });

  it('with the switch off a comment on the bound post does not match, and the poll does nothing', async () => {
    vi.stubEnv('IG_CAPTION_CODE_ENABLED', 'false');
    const commentId = next('18');
    await deliver(igUserA, { id: commentId, text: 'link', media: { id: mediaA.first }, from: { id: next('7') } });
    expect(await offered(commentId) ?? []).not.toContain(flowA);
    expect(await runCaptionCodePoll(B)).toEqual({ bound: 0 });
    expect(graphCalls).toEqual([]);
    // The binding is kept for when the switch is on again.
    expect(await bindingsOf(flowA)).toHaveLength(1);
    // Posting alone reads it too, live and in catch-up, but does not start the poll (v3.3-e).
    const asOwner = { accountId: A, userId: userA, role: 'owner' as const };
    await expect(previewCatchup(asOwner, flowA, {})).rejects.toBeDefined();
    vi.stubEnv('IG_PUBLISHING_ENABLED', 'true');
    expect(await previewCatchup(asOwner, flowA, {})).toHaveProperty('total');
    const seen = next('18');
    await deliver(igUserA, { id: seen, text: 'link', media: { id: mediaA.first }, from: { id: next('7') } });
    expect(await offered(seen)).toContain(flowA);
    graphCalls.length = 0;
    expect(await runCaptionCodePoll(B)).toEqual({ bound: 0 });
    expect(graphCalls).toEqual([]);
  });

  it('finds a waiting extra trigger, skips drafts and inactive flows, and deletes bindings with their flow', async () => {
    const extra = await addFlow(A, userA, { post_scope: 'any' }, [{ trigger_type: 'ig_comment', config: codeTrigger('bx5555') }]);
    await addFlow(A, userA, codeTrigger('bx6666'), [], 'draft');
    await addFlow(B, userB, codeTrigger('bx7777'), [], 'paused');
    expect(await accountsFn()).toEqual([A]);
    media.set(igUserA, [...(media.get(igUserA) ?? []), { id: next('17'), caption: '#bx5555', timestamp: at(30), permalink: null }]);
    expect(await runCaptionCodePoll(A)).toEqual({ bound: 1 });
    expect((await bindingsOf(extra))[0]).toMatchObject({ trigger_index: 1, code: 'bx5555' });
    expect(await accountsFn()).toEqual([]);
    await owner.query('DELETE FROM flows WHERE id=$1', [flowA]);
    expect(await bindingsOf(flowA)).toEqual([]);
  });
});
