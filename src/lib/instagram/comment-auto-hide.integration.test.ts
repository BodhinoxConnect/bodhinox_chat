// igp-e on a real PostgreSQL: hiding comments automatically. Meta is a mocked fetch; everything else is real. Proves that
// a matched comment queues one hide and starts nothing else, that a replay adds nothing, that each switch off leaves the
// old behaviour, that the job runs once and writes no audit row, that the hourly limit (fix-d) holds under parallel workers
// and leaves the comment visible, and the database rules, grants and tenancy.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { failedAutoHides } from '@/components/instagram/comment-moderation-panel';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { getAutomationSettings, updateAutomationSettings } from './automation-settings';
import { queueAutoHide } from './comment-auto-hide';
import { handleCommentActionJob, listModerationComments, requestCommentAction } from './comment-moderation';
import { asWorker } from './connection';
import { processInstagramWebhookJob } from './process-webhook';
import { persistInstagramWebhook } from './webhook';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SWITCH = 'INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED';
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_COMMENT_MODERATION_ENABLED: 'true', [SWITCH]: 'true', INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED: '',
  INSTAGRAM_OWNER_LIMITS_ENABLED: '', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID(), agentA = randomUUID();
const asA = { accountId: A, userId: userA, role: 'owner' as const };
const asB = { accountId: B, userId: userB, role: 'owner' as const };
const agent = { accountId: A, userId: agentA, role: 'agent' as const };
const seed = String(Date.now()).slice(-9), igUserA = `84${seed}`, igUserB = `85${seed}`, plan = `ig_hide_${seed}`;
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
let db: pg.Client;
let igA = '', igB = '', flow = '', n = 0;
const receipts: string[] = [];
const fetchMock = vi.fn();
const logged: unknown[] = [];
const id = (prefix = '18') => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

const comment = (text: string, over: Record<string, unknown> = {}) =>
  ({ id: id(), text, media: { id: id('17') }, from: { id: id('7'), username: 'fan' }, ...over });
async function deliver(value: Record<string, unknown>, field = 'comments', igUser = igUserA): Promise<void> {
  const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now() + ++n, changes: [{ field, value }] }] };
  const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
}
const eventsOf = async (commentId: string) => (await db.query<{ id: string; status: string; rule_id: string | null }>(
  'SELECT id, private_reply_status AS status, rule_id FROM instagram_comment_events WHERE comment_id=$1', [commentId])).rows;
const actionsOf = async (commentId: string) => (await db.query('SELECT * FROM instagram_comment_actions WHERE comment_id=$1 ORDER BY created_at', [commentId])).rows;
const jobs = async (type: string, key: string) => (await db.query('SELECT payload FROM jobs WHERE type=$1 AND dedupe_key=$2', [type, key])).rows;
const dmJob = async (commentId: string) => (await jobs('instagram.private_reply', `igpr:${(await eventsOf(commentId))[0]?.id}`))[0]?.payload;
const rules = (over: { links?: boolean; words?: string[] } = {}, ig = igA) =>
  db.query("UPDATE instagram_accounts SET auto_hide_links=$2, auto_hide_words=$3, status='active' WHERE id=$1", [ig, over.links ?? false, over.words ?? []]);
const queued = async (text = 'see bit.ly/x') => {
  const value = comment(text);
  await deliver(value);
  return (await actionsOf(value.id))[0];
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Hiding Instagram comments automatically on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Auto hide test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB, agentA]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Auto hide A',$2),($3,'Auto hide B',$4)", [A, userA, B, userB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($1,$5,'agent')", [A, userA, B, userB, agentA]);
    const add = async (account: string, user: string, igUser: string) => (await db.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'My.Shop',$3,$4,$5) RETURNING id::text AS id`,
      [account, igUser, encrypt('test-only-ig-token'), SCOPES, user])).rows[0].id as string;
    igA = await add(A, userA, igUserA);
    igB = await add(B, userB, igUserB);
    // A rule and a live flow match every comment of A.
    await db.query(`INSERT INTO instagram_comment_rules(account_id,instagram_account_id,keywords,reply_text,created_by_user_id)
      VALUES($1,$2,'{}','Rule reply',$3)`, [A, igA, userA]);
    const trigger = { post_scope: 'any' };
    flow = (await db.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,'Comment flow','ig_comment',$3,'start','instagram') RETURNING id`, [A, userA, trigger])).rows[0].id;
    const nodes = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'done' } }, { node_key: 'done', node_type: 'end', config: {} }];
    const version = (await db.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,
        fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,'ig_comment',$3,'start','{}'::jsonb,'instagram',$4,$5) RETURNING id`, [A, flow, trigger, JSON.stringify(nodes), userA])).rows[0].id;
    await db.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
    await db.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'No Instagram','{"instagram":false}','{}')`, [plan]);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ success: true })));
    logged.length = 0;
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logged.push(args); });
    await rules({ links: true });
    await rules({}, igB);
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
      await db.query('DELETE FROM plans WHERE id=$1', [plan]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('webhook', () => {
    it('a link queues one hide and starts no flow, rule or DM; a replay adds nothing', async () => {
      const value = comment('Win now https://example.test/x');
      await deliver(value);
      await deliver(value);
      const events = await eventsOf(value.id), actions = await actionsOf(value.id);
      expect(events).toEqual([{ id: expect.any(String), status: 'none', rule_id: null }]);
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ account_id: A, instagram_account_id: igA, media_id: value.media.id, action: 'hide', source: 'auto', reason: 'link',
        status: 'queued', requested_by: null, reply_text: null });
      expect(await jobs('instagram.comment_action', `igca:${A}:${actions[0].id}`)).toEqual([{ payload: { accountId: A, actionId: actions[0].id } }]);
      expect(await dmJob(value.id)).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('queues nothing for a comment that was hidden before or has an action waiting, and never throws', async () => {
      const row = await queued();
      const again = (commentId: string) => asWorker(A, (tx) => queueAutoHide(tx, { accountId: A, instagramAccountId: igA, mediaId: '18', commentId, reason: 'word' }));
      await db.query("UPDATE instagram_comment_actions SET status='done' WHERE id=$1", [row.id]);
      expect(await again(row.comment_id)).toBe('skipped');
      const manual = id();
      await requestCommentAction(asA, igA, { action: 'hide', mediaId: '18', commentId: manual });
      expect(await again(manual)).toBe('skipped');
      expect(await actionsOf(manual)).toHaveLength(1);
      expect(await again(id())).toBe('queued');
    });

    it('a comment with an admin’s action already waiting goes on as any other', async () => {
      const value = comment('bit.ly/x');
      await requestCommentAction(asA, igA, { action: 'reply', mediaId: value.media.id, commentId: value.id, text: 'Thanks' });
      await deliver(value);
      expect(await actionsOf(value.id)).toEqual([expect.objectContaining({ source: 'manual', action: 'reply' })]);
      expect((await eventsOf(value.id))[0].status).toBe('queued');
      expect(await dmJob(value.id)).toMatchObject({ flows: [{ flowId: flow, check: false }] });
    });

    it('hides nothing under Unified Login while the account’s username is unknown', async () => {
      await db.query("UPDATE instagram_accounts SET connection_kind='facebook_page', facebook_page_id='18', username=NULL WHERE id=$1", [igA]);
      const unnamed = comment('bit.ly/x');
      try {
        await deliver(unnamed);
        await db.query("UPDATE instagram_accounts SET username='My.Shop' WHERE id=$1", [igA]);
        const named = comment('bit.ly/x');
        await deliver(named);
        expect(await eventsOf(unnamed.id)).toHaveLength(1);
        expect(await actionsOf(unnamed.id)).toEqual([]);
        expect(await actionsOf(named.id)).toHaveLength(1);
      } finally {
        await db.query("UPDATE instagram_accounts SET connection_kind='instagram_login', facebook_page_id=NULL, username='My.Shop' WHERE id=$1", [igA]);
      }
    });

    it('a blocked word is kept out of jobs, actions, audit rows and logs; a reply under a comment is hidden too', async () => {
      await rules({ words: ['zqxword'] });
      const value = comment('you ZQXword!', { parent_id: id() });
      await deliver(value);
      const [row] = await actionsOf(value.id);
      expect(row).toMatchObject({ source: 'auto', reason: 'word' });
      await handleCommentActionJob(A, { accountId: A, actionId: row.id });
      const stored = await db.query(`SELECT (SELECT count(*) FROM jobs WHERE tenant_id=$1 AND payload::text ILIKE '%zqxword%')
        + (SELECT count(*) FROM audit_logs WHERE account_id=$1 AND metadata::text ILIKE '%zqxword%')
        + (SELECT count(*) FROM instagram_comment_actions x WHERE account_id=$1 AND x::text ILIKE '%zqxword%') AS n`, [A]);
      expect(Number(stored.rows[0].n)).toBe(0);
      expect(JSON.stringify(logged).toLowerCase()).not.toContain('zqxword');
    });

    it('the person’s next clean comment on the post still counts as their first', async () => {
      const bad = comment('bit.ly/x');
      await deliver(bad);
      const clean = { ...bad, id: id(), text: 'Price please' };
      await deliver(clean);
      expect(await actionsOf(clean.id)).toEqual([]);
      expect((await eventsOf(clean.id))[0].status).toBe('queued');
      expect(await dmJob(clean.id)).toMatchObject({ flows: [{ flowId: flow, check: false }] });
    });

    it('leaves every other comment as it was: switch off, rules off, no post id', async () => {
      vi.stubEnv(SWITCH, '');
      const off = comment('bit.ly/x');
      await deliver(off);
      vi.stubEnv(SWITCH, 'true');
      const noPost = comment('bit.ly/x', { media: undefined });
      await deliver(noPost);
      await rules();
      const noRule = comment('bit.ly/x');
      await deliver(noRule);
      for (const value of [off, noPost, noRule]) {
        expect(await actionsOf(value.id)).toEqual([]);
        expect((await eventsOf(value.id))[0].status).toBe('queued');
        expect(await dmJob(value.id)).toBeDefined();
      }
    });

    it('never hides a Live comment, the account’s own comment, or anything on a plan without Instagram', async () => {
      const live = comment('bit.ly/x');
      await deliver(live, 'live_comments');
      const ownById = comment('bit.ly/x', { from: { id: igUserA, username: 'my.shop' } });
      await deliver(ownById);
      expect(await eventsOf(ownById.id)).toEqual([]);
      // Unified Login may name the account by another id.
      const ownByName = comment('bit.ly/x', { from: { id: id('7'), username: 'my.shop' } });
      await deliver(ownByName);
      const noPlan = comment('bit.ly/x');
      await db.query('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [A, plan]);
      try { await deliver(noPlan); } finally { await db.query('DELETE FROM account_subscriptions WHERE account_id=$1', [A]); }
      for (const value of [live, ownByName, noPlan]) {
        expect(await eventsOf(value.id)).toHaveLength(1);
        expect(await actionsOf(value.id)).toEqual([]);
      }
    });

    it('uses each workspace’s own rules, and neither sees the other’s rows', async () => {
      await rules({ words: ['scam'] });
      const a = comment('a scam'), b = comment('a scam');
      await deliver(a);
      await deliver(b, 'comments', igUserB);
      expect(await actionsOf(a.id)).toHaveLength(1);
      expect(await eventsOf(b.id)).toHaveLength(1);
      expect(await actionsOf(b.id)).toEqual([]);
      expect(await withTenant(asB, (tx) => tx.$queryRaw`SELECT id FROM instagram_comment_actions WHERE comment_id=${a.id}`)).toEqual([]);
    });
  });

  describe('job', () => {
    const run = (actionId: string) => handleCommentActionJob(A, { accountId: A, actionId });
    const audits = async (actionId: string) => (await db.query('SELECT action FROM audit_logs WHERE resource_id=$1', [actionId])).rows.map((r) => r.action);
    const state = async (actionId: string) => (await db.query('SELECT status, error_code FROM instagram_comment_actions WHERE id=$1', [actionId])).rows[0];

    it('hides once and writes no audit row; a manual hide still does', async () => {
      const row = await queued();
      await run(row.id);
      await run(row.id);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string | URL, RequestInit];
      expect(String(url)).toContain(row.comment_id);
      expect(init.method).toBe('POST');
      expect(await state(row.id)).toEqual({ status: 'done', error_code: null });
      expect(await audits(row.id)).toEqual([]);
      const manual = await requestCommentAction(asA, igA, { action: 'hide', mediaId: '18', commentId: id() });
      await run(manual.id);
      expect((await audits(manual.id)).sort()).toEqual(['instagram.comment.hide', 'instagram.comment.hide.done']);
    });

    it('calls nothing once the switch is off, while manual actions still run', async () => {
      const row = await queued();
      const manual = await requestCommentAction(asA, igA, { action: 'hide', mediaId: '18', commentId: id() });
      vi.stubEnv(SWITCH, '');
      await run(row.id);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await state(row.id)).toEqual({ status: 'failed', error_code: 'disabled' });
      await run(manual.id);
      expect(await state(manual.id)).toEqual({ status: 'done', error_code: null });
    });

    it('an unclear answer is unknown and never repeated', async () => {
      const row = await queued();
      fetchMock.mockImplementation(async () => { throw new TypeError('socket hang up'); });
      await run(row.id);
      await run(row.id);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await state(row.id)).toEqual({ status: 'unknown', error_code: 'outcome_unknown' });
    });

    it('the Moderate page gets the source and the reason', async () => {
      const row = await queued();
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: row.comment_id, text: 'x', hidden: true }] })));
      const page = await listModerationComments(asA, igA, row.media_id);
      expect(page.actions).toEqual([expect.objectContaining({ id: row.id, commentId: row.comment_id, action: 'hide', source: 'auto', reason: 'link' })]);
    });

    it('the Moderate page keeps an older action on a comment it shows, however many comments were hidden since', async () => {
      const media = id('17'), old = id(), reply = id();
      const add = (commentId: string, action: string, status: string, minutes: number, source = 'manual') => db.query(
        `INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,action,status,source,reason,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,now() - make_interval(mins => $9))`, [A, igA, media, commentId, action, status, source, source === 'auto' ? 'link' : null, minutes]);
      await add(old, 'delete', 'unknown', 500);
      await add(reply, 'hide', 'done', 400, 'auto');
      await add(reply, 'unhide', 'failed', 300);
      await add(reply, 'unhide', 'failed', 299);
      for (let i = 0; i < 60; i++) await add(id(), 'hide', 'done', i, 'auto');
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: old, text: 'x', replies: { data: [{ id: reply, text: 'y', hidden: true }] } }] })));
      const { actions } = await listModerationComments(asA, igA, media);
      expect(actions.map((row) => [row.commentId, row.action, row.status])).toEqual([[reply, 'unhide', 'failed'], [reply, 'hide', 'done'], [old, 'delete', 'unknown']]);
    });
  });

  it('the Moderate page keeps the failed automatic hide beside a newer hide by hand that failed too', async () => {
    const media = id('17'), comment = id();
    for (const [source, reason, minutes] of [['auto', 'link', 3], ['manual', null, 2], ['manual', null, 1]]) await db.query(
      `INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,action,status,error_code,source,reason,created_at)
       VALUES($1,$2,$3,$4,'hide','failed','rate_limited',$5,$6,now() - make_interval(mins => $7))`, [A, igA, media, comment, source, reason, minutes]);
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: comment, text: 'x', hidden: false }] })));
    const { actions } = await listModerationComments(asA, igA, media);
    expect(actions.map((row) => [row.source, row.reason])).toEqual([['manual', null], ['auto', 'link']]);
    expect([...failedAutoHides(actions)]).toEqual([[comment, { reason: 'link', errorCode: 'rate_limited' }]]);
  });

  describe('hourly limit (fix-d)', () => {
    const limit = (value: number, ig = igA) => db.query('UPDATE instagram_accounts SET auto_hide_hourly_limit=$2 WHERE id=$1', [ig, value]);
    const hide = (commentId: string, account = A, ig = igA) =>
      asWorker(account, (tx) => queueAutoHide(tx, { accountId: account, instagramAccountId: ig, mediaId: '18', commentId, reason: 'link' }));
    const stateOf = async (commentId: string) => (await actionsOf(commentId)).map((row) => [row.status, row.error_code]);
    const hideJobs = async (commentIds: string[]) => (await db.query(`SELECT count(*)::int AS n FROM jobs j JOIN instagram_comment_actions a
      ON j.dedupe_key='igca:' || a.account_id || ':' || a.id WHERE j.type='instagram.comment_action' AND a.comment_id=ANY($1)`, [commentIds])).rows[0].n;
    const anHourAgo = (commentIds: string[]) => db.query("UPDATE instagram_comment_actions SET created_at=now() - interval '61 minutes' WHERE comment_id=ANY($1)", [commentIds]);

    // Each test starts with no automatic hide in the last hour.
    beforeEach(async () => { await db.query("DELETE FROM instagram_comment_actions WHERE instagram_account_id=ANY($1::uuid[]) AND source='auto'", [[igA, igB]]); });
    afterEach(async () => { await db.query('UPDATE instagram_accounts SET auto_hide_hourly_limit=200 WHERE id=ANY($1::uuid[])', [[igA, igB]]); });

    it('over the limit a comment stays visible, starts nothing and is marked under Moderate; a replay adds nothing', async () => {
      await limit(2);
      const media = { id: id('17') };
      const values = [1, 2, 3].map(() => comment('bit.ly/x', { media }));
      const intents = async () => (await db.query('SELECT count(*)::int AS n FROM outbound_intents WHERE account_id=$1', [A])).rows[0].n;
      const before = await intents();
      for (const value of values) await deliver(value);
      const [first, second, third] = values;
      expect(await stateOf(first.id)).toEqual([['queued', null]]);
      expect(await stateOf(second.id)).toEqual([['queued', null]]);
      const [capped] = await actionsOf(third.id);
      expect(capped).toMatchObject({ status: 'failed', error_code: 'hourly_limit', source: 'auto', action: 'hide', reason: 'link', requested_by: null });
      expect(await hideJobs([first.id, second.id])).toBe(2);
      const untouched = async () => {
        expect(await stateOf(third.id)).toEqual([['failed', 'hourly_limit']]);
        expect(await hideJobs([third.id])).toBe(0);
        // The live flow and the rule of A match every comment; neither starts.
        expect(await eventsOf(third.id)).toEqual([{ id: expect.any(String), status: 'none', rule_id: null }]);
        expect(await dmJob(third.id)).toBeUndefined();
      };
      await untouched();
      await deliver(third);
      expect(await hide(third.id)).toBe('skipped');
      await untouched();
      // Even with free slots again it is never queued later.
      await anHourAgo([first.id, second.id]);
      expect(await hide(third.id)).toBe('skipped');
      await untouched();
      expect(await intents()).toBe(before);
      expect(fetchMock).not.toHaveBeenCalled();

      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: third.id, text: 'x', hidden: false }] })));
      const page = await listModerationComments(asA, igA, media.id);
      expect([...failedAutoHides(page.actions)]).toEqual([[third.id, { reason: 'link', errorCode: 'hourly_limit' }]]);
      // An admin still hides it by hand.
      expect((await requestCommentAction(asA, igA, { action: 'hide', mediaId: media.id, commentId: third.id })).status).toBe('queued');
    });

    it('slots free up after an hour, a capped comment takes none, and a hide that failed or is unclear keeps its own', async () => {
      await limit(2);
      const taken = [id(), id()];
      for (const commentId of taken) expect(await hide(commentId)).toBe('queued');
      await db.query("UPDATE instagram_comment_actions SET status='failed', error_code='rate_limited' WHERE comment_id=$1", [taken[0]]);
      await db.query("UPDATE instagram_comment_actions SET status='unknown', error_code='outcome_unknown' WHERE comment_id=$1", [taken[1]]);
      for (let i = 0; i < 5; i++) expect(await hide(id())).toBe('capped');
      await anHourAgo(taken);
      expect(await hide(id())).toBe('queued');
      expect(await hide(id())).toBe('queued');
      expect(await hide(id())).toBe('capped');
    });

    it('over the limit a comment with an admin action still queued goes on as usual: nothing is recorded and its automation runs', async () => {
      await limit(1);
      expect(await hide(id())).toBe('queued');
      const value = comment('bit.ly/x');
      await requestCommentAction(asA, igA, { action: 'reply', mediaId: value.media.id, commentId: value.id, text: 'Thanks' });
      await deliver(value);
      expect((await actionsOf(value.id)).map((row) => [row.source, row.action, row.status])).toEqual([['manual', 'reply', 'queued']]);
      expect((await eventsOf(value.id))[0].status).toBe('queued');
      expect(await dmJob(value.id)).toBeDefined();
    });

    it('parallel workers never go over the limit', async () => {
      const run = async () => {
        const ids = Array.from({ length: 8 }, () => id());
        const outcomes = await Promise.all(ids.map((commentId) => hide(commentId)));
        return { ids, queued: outcomes.filter((o) => o === 'queued').length, capped: outcomes.filter((o) => o === 'capped').length };
      };
      const free = await run();
      expect(free).toMatchObject({ queued: 8, capped: 0 });
      expect(await hideJobs(free.ids)).toBe(8);
      await anHourAgo(free.ids);
      await limit(3);
      const full = await run();
      expect(full).toMatchObject({ queued: 3, capped: 5 });
      expect(await hideJobs(full.ids)).toBe(3);
    });

    it('counts each workspace on its own', async () => {
      await limit(1);
      await limit(1, igB);
      expect(await hide(id())).toBe('queued');
      expect(await hide(id())).toBe('capped');
      expect(await hide(id(), B, igB)).toBe('queued');
      // Another workspace's account is not found: nothing is queued or stored for it.
      const foreign = id();
      await expect(hide(foreign, B, igA)).rejects.toThrow();
      expect(await actionsOf(foreign)).toEqual([]);
    });

    it('with the switch off the limit does nothing: no row is written and automations run', async () => {
      await limit(1);
      vi.stubEnv(SWITCH, '');
      const values = [comment('bit.ly/x'), comment('bit.ly/x')];
      for (const value of values) {
        await deliver(value);
        expect(await actionsOf(value.id)).toEqual([]);
        expect((await eventsOf(value.id))[0].status).toBe('queued');
        expect(await dmJob(value.id)).toBeDefined();
      }
    });

    it('an admin changes the limit, audited; a member and another workspace cannot', async () => {
      await hide(id());
      await limit(1);
      await hide(id());
      await limit(200);
      expect((await getAutomationSettings(agent, igA)).autoHide).toMatchObject({ hourlyLimit: 200, hiddenLastHour: 1, hiddenLastDay: 1 });
      expect((await updateAutomationSettings(asA, igA, { autoHideHourlyLimit: 50 })).autoHide).toMatchObject({ hourlyLimit: 50, links: true });
      expect((await db.query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='instagram.automation_settings.update' ORDER BY created_at DESC LIMIT 1", [A])).rows[0].metadata)
        .toEqual({ auto_hide_hourly_limit: 50 });
      for (const value of [0, 1001, 1.5, NaN]) await expect(updateAutomationSettings(asA, igA, { autoHideHourlyLimit: value })).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(updateAutomationSettings(agent, igA, { autoHideHourlyLimit: 60 })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(updateAutomationSettings(asB, igA, { autoHideHourlyLimit: 60 })).rejects.toMatchObject({ code: 'not_found' });
      await expect(getAutomationSettings(asB, igA)).rejects.toMatchObject({ code: 'not_found' });
      expect((await getAutomationSettings(asA, igA)).autoHide!.hourlyLimit).toBe(50);
    });
  });

  describe('settings', () => {
    const audit = async () => (await db.query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='instagram.automation_settings.update' ORDER BY created_at DESC LIMIT 1", [A])).rows[0]?.metadata;

    it('an admin changes them; the words are normalised and only their number is audited', async () => {
      await queued();
      const view = await updateAutomationSettings(asA, igA, { autoHideLinks: false, autoHideWords: [' Zqxword ', 'ZQXWORD', 'Bad  word'], autoHideAiSpam: true });
      expect(view).toEqual({ instagramAccountId: igA, autoHide: { links: false, words: ['zqxword', 'bad word'], aiSpam: true, hiddenLastDay: expect.any(Number),
        hourlyLimit: 200, hiddenLastHour: expect.any(Number) } });
      expect(view.autoHide!.hiddenLastDay).toBeGreaterThan(0);
      expect(await audit()).toEqual({ auto_hide_links: false, auto_hide_ai_spam: true, auto_hide_words_count: 2 });
      expect((await updateAutomationSettings(asA, igA, { autoHideWords: Array.from({ length: 120 }, (_, i) => `word${i % 80}`) })).autoHide!.words).toHaveLength(80);
      expect((await updateAutomationSettings(asA, igA, { autoHideWords: [] })).autoHide).toMatchObject({ words: [], aiSpam: true });
      expect(await audit()).toEqual({ auto_hide_words_count: 0 });
      expect((await getAutomationSettings(agent, igA)).autoHide).toBeDefined();
    });

    it('refuses bad words, a member, another workspace, and any change while the switch is off', async () => {
      for (const words of [['a'], ['x'.repeat(41)], Array.from({ length: 101 }, (_, i) => `word${i}`)])
        await expect(updateAutomationSettings(asA, igA, { autoHideWords: words })).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(updateAutomationSettings(agent, igA, { autoHideLinks: false })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(updateAutomationSettings(asB, igA, { autoHideLinks: false })).rejects.toMatchObject({ code: 'not_found' });
      vi.stubEnv(SWITCH, '');
      vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
      expect(await getAutomationSettings(asA, igA)).not.toHaveProperty('autoHide');
      for (const patch of [{ autoHideLinks: false }, { autoHideWords: [] }, { autoHideAiSpam: true }, { autoHideHourlyLimit: 50 }])
        await expect(updateAutomationSettings(asA, igA, patch)).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      expect((await db.query('SELECT auto_hide_links AS v FROM instagram_accounts WHERE id=$1', [igA])).rows[0].v).toBe(true);
    });
  });

  describe('database rules', () => {
    const insert = (columns: string, values: string) =>
      `INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,${columns}) VALUES('${A}','${igA}','18','${id()}',${values})`;
    const worker = (sql: string) => asWorker(A, (tx) => tx.$executeRawUnsafe(sql));

    it('an automatic action can only hide, has a reason and nobody behind it, and never changes', async () => {
      await expect(worker(insert('action,source,reason', "'delete','auto','link'"))).rejects.toThrow(/auto_check/);
      await expect(worker(insert('action,source', "'hide','auto'"))).rejects.toThrow(/auto_check/);
      await expect(worker(insert('action,source,reason', "'hide','manual','link'"))).rejects.toThrow(/auto_check/);
      await expect(worker(insert('action,source,reason,requested_by', `'hide','auto','link','${userA}'`))).rejects.toThrow(/auto_check/);
      await expect(worker(insert('action,source,reason', "'hide','auto','other'"))).rejects.toThrow(/reason_check/);
      const row = await queued();
      for (const change of ["reason='word'", "source='manual', reason=NULL"])
        await expect(worker(`UPDATE instagram_comment_actions SET ${change} WHERE id='${row.id}'`)).rejects.toThrow(/instagram_comment_action_fixed/);
    });

    it('the app role can neither make an automatic row nor write the rules', async () => {
      const app = (sql: string) => withTenant(asA, (tx) => tx.$executeRawUnsafe(sql));
      await expect(app(insert('action,source,reason', "'hide','auto','link'"))).rejects.toThrow(/permission denied/);
      const { id: manual } = await requestCommentAction(asA, igA, { action: 'hide', mediaId: '18', commentId: id() });
      expect((await db.query('SELECT source, reason FROM instagram_comment_actions WHERE id=$1', [manual])).rows).toEqual([{ source: 'manual', reason: null }]);
      for (const change of ['auto_hide_links=false', "auto_hide_words='{}'", 'auto_hide_ai_spam=true', 'auto_hide_hourly_limit=1000'])
        await expect(app(`UPDATE instagram_accounts SET ${change} WHERE id='${igA}'`)).rejects.toThrow(/permission denied/);
    });

    it('the app role cannot store a capped row, and the hourly limit stays between 1 and 1000', async () => {
      await expect(withTenant(asA, (tx) => tx.$executeRawUnsafe(insert('action,source,reason,status,error_code', "'hide','auto','link','failed','hourly_limit'"))))
        .rejects.toThrow(/permission denied/);
      for (const value of [0, 1001]) await expect(db.query('UPDATE instagram_accounts SET auto_hide_hourly_limit=$2 WHERE id=$1', [igA, value]))
        .rejects.toThrow(/auto_hide_hourly_limit_check/);
    });

    it('refuses more than 100 words and an empty slot', async () => {
      for (const words of ["array_fill('spam'::text, ARRAY[101])", "ARRAY['spam', NULL]", "ARRAY[repeat('x', 4001)]"])
        await expect(db.query(`UPDATE instagram_accounts SET auto_hide_words=${words} WHERE id='${igA}'`)).rejects.toThrow(/auto_hide_words_check/);
    });
  });
});
