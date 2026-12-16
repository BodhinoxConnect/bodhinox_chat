// igp-d on a real PostgreSQL: comment moderation by hand. Meta is a mocked fetch; everything else is real. Proves the
// request transaction (action, job and audit row together), tenancy, RLS, grants and the guard trigger, one queued
// action per comment or post, and that an unclear answer from Meta is never repeated.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { asWorker } from './connection';
import { getCommentAction, handleCommentActionJob, listModerationComments, requestCommentAction, type CommentActionInput } from './comment-moderation';
import { processInstagramWebhookJob } from './process-webhook';
import { persistInstagramWebhook } from './webhook';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const asA = { accountId: A, userId: userA, role: 'owner' as const };
const asB = { accountId: B, userId: userB, role: 'owner' as const };
const seed = String(Date.now()).slice(-9), igUserA = `86${seed}`, igUserB = `87${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const env = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_COMMENT_MODERATION_ENABLED: 'true', INSTAGRAM_APP_ID: '123', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
let db: pg.Client;
let igA = '', igB = '', n = 0;
const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const id = () => `5${seed}${++n}`;

const rowOf = async (actionId: string) => (await db.query('SELECT * FROM instagram_comment_actions WHERE id=$1', [actionId])).rows[0];
const jobsOf = async (actionId: string) => (await db.query('SELECT type, tenant_id, payload, status, dedupe_key FROM jobs WHERE dedupe_key=$1', [`igca:${A}:${actionId}`])).rows;
const intentOf = async (actionId: string) => (await db.query('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [A, `%ig-comment-action:${actionId}`])).rows;
const run = (actionId: string, account = A) => handleCommentActionJob(account, { accountId: account, actionId });
const request = (input: Partial<Record<'action' | 'mediaId' | 'commentId' | 'text', string>> = {}) =>
  requestCommentAction(asA, igA, { action: 'hide', mediaId: '18', commentId: id(), ...input } as CommentActionInput);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram comment moderation on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Moderation test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Moderation A',$2),($3,'Moderation B',$4)", [A, userA, B, userB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, userA, B, userB]);
    const add = async (account: string, user: string, igUser: string) => (await db.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text AS id`,
      [account, igUser, encrypt('test-only-ig-token'), SCOPES, user])).rows[0].id as string;
    igA = await add(A, userA, igUserA);
    igB = await add(B, userB, igUserB);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    answer({ success: true, id: '999' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await db.query("UPDATE instagram_accounts SET status='active', scopes=$2 WHERE id=$1", [igA, SCOPES]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('writes the action, its job and an audit row of ids together, and calls nothing', async () => {
    const comment = id();
    const { id: actionId, status } = await request({ action: 'reply', commentId: comment, text: ' Thank you ' });
    expect(status).toBe('queued');
    expect(await rowOf(actionId)).toMatchObject({ account_id: A, instagram_account_id: igA, media_id: '18', comment_id: comment, action: 'reply',
      reply_text: 'Thank you', status: 'queued', requested_by: userA, result_id: null, error_code: null });
    expect(await jobsOf(actionId)).toEqual([{ type: 'instagram.comment_action', tenant_id: A, payload: { accountId: A, actionId }, status: 'pending',
      dedupe_key: `igca:${A}:${actionId}` }]);
    const audit = (await db.query('SELECT action, user_id::text AS user_id, metadata FROM audit_logs WHERE resource_id=$1', [actionId])).rows;
    expect(audit).toEqual([{ action: 'instagram.comment.reply', user_id: userA, metadata: { instagram_account_id: igA, media_id: '18', comment_id: comment } }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps workspaces apart: accounts, actions and jobs', async () => {
    const { id: actionId } = await request();
    await expect(requestCommentAction(asB, igA, { action: 'hide', mediaId: '18', commentId: '17' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(listModerationComments(asB, igA, '18')).rejects.toMatchObject({ code: 'not_found' });
    await expect(getCommentAction(asB, igA, actionId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getCommentAction(asB, igB, actionId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await getCommentAction(asA, igA, actionId)).toMatchObject({ id: actionId, status: 'queued', errorCode: null });
    await run(actionId, B);
    expect((await rowOf(actionId)).status).toBe('queued');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await withTenant(asB, (tx) => tx.$queryRaw`SELECT id FROM instagram_comment_actions WHERE id=${actionId}::uuid`)).toEqual([]);
  });

  it('lets the app role insert queued rows as the signed-in admin only, and change nothing', async () => {
    const { id: actionId } = await request();
    const asApp = (role: 'owner' | 'agent', sql: string) => withTenant({ ...asA, role }, (tx) => tx.$executeRawUnsafe(sql));
    const insert = (user: string, account = A, ig = igA) =>
      `INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,action,requested_by) VALUES('${account}','${ig}','18','${id()}','hide','${user}')`;
    expect(await asApp('owner', insert(userA))).toBe(1);
    await expect(asApp('owner', insert(userB))).rejects.toThrow(/row-level security/);
    await expect(asApp('owner', insert(userA, B, igB))).rejects.toThrow(/row-level security/);
    await expect(asApp('owner', `INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,action,requested_by,status)
      VALUES('${A}','${igA}','18','${id()}','hide','${userA}','done')`)).rejects.toThrow(/permission denied/);
    await expect(asApp('owner', `UPDATE instagram_comment_actions SET status='done' WHERE id='${actionId}'`)).rejects.toThrow(/permission denied/);
    await expect(asApp('owner', `DELETE FROM instagram_comment_actions WHERE id='${actionId}'`)).rejects.toThrow(/permission denied/);
    // The database reads the member's live role, whatever the caller says.
    await db.query("UPDATE account_memberships SET role='agent' WHERE account_id=$1 AND user_id=$2", [A, userA]);
    try {
      await expect(asApp('agent', insert(userA))).rejects.toThrow(/row-level security/);
    } finally {
      await db.query("UPDATE account_memberships SET role='owner' WHERE account_id=$1 AND user_id=$2", [A, userA]);
    }
  });

  it('the guard trigger holds for the worker too, and the checks refuse impossible rows', async () => {
    const { id: actionId } = await request();
    const worker = (sql: string) => asWorker(A, (tx) => tx.$executeRawUnsafe(sql));
    await expect(worker(`UPDATE instagram_comment_actions SET action='delete' WHERE id='${actionId}'`)).rejects.toThrow(/instagram_comment_action_fixed/);
    await expect(worker(`UPDATE instagram_comment_actions SET comment_id='1' WHERE id='${actionId}'`)).rejects.toThrow(/instagram_comment_action_fixed/);
    await worker(`UPDATE instagram_comment_actions SET status='unknown' WHERE id='${actionId}'`);
    for (const status of ['queued', 'done'])
      await expect(worker(`UPDATE instagram_comment_actions SET status='${status}' WHERE id='${actionId}'`)).rejects.toThrow(/status_transition/);
    const bad = (columns: string, values: string) => db.query(`INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,${columns}) VALUES('${A}','${igA}','18',${values})`);
    await expect(bad('action', "'hide'")).rejects.toThrow(/check constraint/);
    await expect(bad('action,comment_id', "'comments_off','1'")).rejects.toThrow(/check constraint/);
    await expect(bad('action,comment_id', "'reply','1'")).rejects.toThrow(/check constraint/);
    await expect(bad('action,comment_id,reply_text', "'hide','1','x'")).rejects.toThrow(/check constraint/);
    await expect(bad('action,comment_id', "'block','1'")).rejects.toThrow(/check constraint/);
  });

  it('runs one action per comment or post at a time, and frees a comment whose job is gone', async () => {
    const comment = id();
    const both = await Promise.allSettled([request({ commentId: comment }), request({ commentId: comment, action: 'delete' })]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'action_in_progress' });
    const first = (both.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ id: string }>).value.id;
    await request(); // another comment is free
    const media = id();
    const post = await requestCommentAction(asA, igA, { action: 'comments_off', mediaId: media });
    await expect(requestCommentAction(asA, igA, { action: 'comments_on', mediaId: media })).rejects.toMatchObject({ code: 'action_in_progress' });
    await run(post.id);
    await requestCommentAction(asA, igA, { action: 'comments_on', mediaId: media });

    await db.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [`igca:${A}:${first}`]);
    const next = await request({ commentId: comment });
    expect(next.id).not.toBe(first);
    expect(await rowOf(first)).toMatchObject({ status: 'unknown', error_code: 'outcome_unknown' });
  });

  it('runs an action once: a second run of the job calls nothing', async () => {
    const { id: actionId } = await request({ action: 'reply', text: 'Thanks' });
    await run(actionId);
    await run(actionId);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(new URL(fetchMock.mock.calls[0][0] as string).host).toBe('graph.instagram.com');
    expect(await rowOf(actionId)).toMatchObject({ status: 'done', result_id: '999', error_code: null });
    expect(await intentOf(actionId)).toEqual([{ status: 'accepted' }]);
    expect((await db.query('SELECT action, user_id::text AS user_id, metadata FROM audit_logs WHERE resource_id=$1 ORDER BY created_at', [actionId])).rows[1])
      .toEqual({ action: 'instagram.comment.reply.done', user_id: userA, metadata: { error_code: null } });
  });

  it.each([['send_again', 'failed', 'unknown'], ['was_sent', 'accepted', 'done']] as const)(
    'Needs review "%s" on a stuck action never lets its pending job call Instagram again', async (decision, intentStatus, rowStatus) => {
      const { id: actionId } = await request({ action: 'reply', text: 'Thanks' });
      // The worker died during the call: the action is queued, its job is pending and the intent is stuck.
      const intent = (await db.query(`INSERT INTO outbound_intents(account_id,idempotency_key,status,job_id,updated_at)
        SELECT $1,$2,'dispatching',id,now() - interval '11 minutes' FROM jobs WHERE dedupe_key=$3 RETURNING id::text AS id`,
      [A, `${A}:ig-comment-action:${actionId}`, `igca:${A}:${actionId}`])).rows[0].id as string;
      expect(await resolveNeedsReview(asA, intent, decision)).toMatchObject({ requeued: false });
      expect(await intentOf(actionId)).toEqual([{ status: intentStatus }]);
      expect(await jobsOf(actionId)).toHaveLength(1);
      await run(actionId);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await rowOf(actionId)).status).toBe(rowStatus);
    });

  it('never repeats an unclear answer, not even when the worker stopped before settling the row', async () => {
    for (const break_ of [() => answer({ success: false }), () => answer({}, 500), () => fetchMock.mockRejectedValue(new TypeError('socket closed'))]) {
      fetchMock.mockReset();
      break_();
      const { id: actionId } = await request({ action: 'delete' });
      await run(actionId);
      expect(await rowOf(actionId)).toMatchObject({ status: 'unknown', error_code: 'outcome_unknown' });
      expect(await intentOf(actionId)).toEqual([{ status: 'unknown' }]);
      const calls = fetchMock.mock.calls.length;
      await run(actionId);
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      expect(calls).toBe(1);
    }
    // The worker died after claiming the intent: the row is still queued when the job runs again.
    fetchMock.mockReset();
    const { id: crashed } = await request({ action: 'delete' });
    await db.query("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [A, `${A}:ig-comment-action:${crashed}`]);
    await run(crashed);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rowOf(crashed)).toMatchObject({ status: 'unknown', error_code: 'outcome_unknown' });
  });

  it('a refusal fails the action, and the admin may ask again', async () => {
    const comment = id();
    answer({ error: { message: 'private words', code: 100 } }, 400);
    const first = await request({ commentId: comment });
    await run(first.id);
    expect(await rowOf(first.id)).toMatchObject({ status: 'failed', error_code: 'meta_rejected' });
    expect(await intentOf(first.id)).toEqual([{ status: 'failed' }]);
    answer({ success: true });
    const second = await request({ commentId: comment });
    await run(second.id);
    expect((await rowOf(second.id)).status).toBe('done');
  });

  it('turned off, disconnected or without the permission after the click: fails without a call', async () => {
    const off = await request(), gone = await request(), scope = await request();
    vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', '');
    await run(off.id);
    await expect(request()).rejects.toMatchObject({ code: 'instagram_not_enabled' });
    vi.stubEnv('INSTAGRAM_COMMENT_MODERATION_ENABLED', 'true');
    await db.query("UPDATE instagram_accounts SET status='disconnected' WHERE id=$1", [igA]);
    await run(gone.id);
    await expect(request()).rejects.toMatchObject({ code: 'instagram_account_disconnected' });
    await db.query("UPDATE instagram_accounts SET status='active', scopes=$2 WHERE id=$1", [igA, SCOPES.slice(0, 2)]);
    await run(scope.id);
    await expect(request()).rejects.toMatchObject({ code: 'instagram_permission_missing' });
    expect([(await rowOf(off.id)).error_code, (await rowOf(gone.id)).error_code, (await rowOf(scope.id)).error_code])
      .toEqual(['disabled', 'account_unavailable', 'permission_missing']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists live comments with the post\'s actions and stores none of their text', async () => {
    const media = id(), comment = id(), text = `customer words ${randomUUID()}`;
    const { id: actionId } = await request({ mediaId: media, commentId: comment });
    answer({ data: [{ id: comment, text, username: 'fan', hidden: false }], is_comment_enabled: true });
    const page = await listModerationComments(asA, igA, media);
    expect(page).toMatchObject({ comments: [{ id: comment, text, own: false }], commentsEnabled: true, next: null, actions: [{ id: actionId, commentId: comment, status: 'queued' }] });
    expect((await db.query('SELECT count(*)::int AS n FROM instagram_comment_events WHERE account_id=$1', [A])).rows[0].n).toBe(0);
  });

  it('a reply posted from here comes back on the webhook as the account\'s own comment and starts nothing', async () => {
    const comment = id();
    await db.query(`INSERT INTO instagram_comment_rules(account_id,instagram_account_id,keywords,reply_text,active,created_by_user_id)
      VALUES($1,$2,ARRAY['thanks'],'We sent you a DM',true,$3)`, [A, igA, userA]);
    const body = { object: 'instagram', entry: [{ id: igUserA, time: Date.now(),
      changes: [{ field: 'comments', value: { id: comment, text: 'Thanks', media: { id: '18' }, from: { id: igUserA, username: 'shop' } } }] }] };
    const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
    try {
      await processInstagramWebhookJob({ receiptId });
      expect((await db.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='instagram.private_reply'", [A])).rows[0].n).toBe(0);
    } finally {
      await db.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId'=$1", [receiptId]);
      await db.query('DELETE FROM webhook_receipts WHERE id=$1', [receiptId]);
    }
  });
});
