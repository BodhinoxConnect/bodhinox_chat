// Stage 2 (2D) on a real PostgreSQL: the flow builder's post picker
// (listPickerMedia). Instagram's Graph API is mocked: no request leaves the test.
//   - an agent reads the posts of its own workspace's account, with that account's own token
//   - another workspace's account id is not_found before any token is loaded or Instagram called
//   - a viewer is refused; a disconnected account is refused; nothing is written
//   - a post link names the flows that listen on that post, as published and as the engine reads them (A06)
//   - Meta failures become fixed codes; everything is refused while Instagram is off
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

const graph = vi.hoisted(() => ({ listMediaPage: vi.fn(), onConnection: vi.fn((_kind: unknown, run: () => unknown) => run()) }));
vi.mock('@/lib/instagram/graph', async (original) => ({ ...(await original<typeof import('@/lib/instagram/graph')>()), ...graph }));

import { findPostByLink, listPickerMedia } from './media-picker';
import { InstagramError } from './errors';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

// Only the comment scope is missing: the picker needs no more than basic access.
const BASIC = ['instagram_business_basic', 'instagram_business_manage_messages'];
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, agentA, viewerA, ownerB];
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let igA = '', igGone = '', igB = '';

const actor = (role: 'owner' | 'agent' | 'viewer', userId = role === 'agent' ? agentA : role === 'viewer' ? viewerA : ownerA) =>
  ({ accountId: accountA, userId, role });
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof InstagramError ? e.code : String(e)));
const post = { id: '17890001', caption: 'Sale', mediaType: 'IMAGE', previewUrl: null, permalink: null, timestamp: null, isReel: false };

function enable() {
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
  vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-ig-secret');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
}

async function addAccount(accountId: string, userId: string, igUserId: string, token: string | null, status = 'active'): Promise<string> {
  return (await owner.query(
    `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,status,connected_by_user_id,token_expires_at)
     VALUES($1,$2,'shop',$3,$4,$5,$6,now()+interval '50 days') RETURNING id`,
    [accountId, igUserId, token === null ? null : encrypt(token), BASIC, status, userId])).rows[0].id;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram post picker on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'IG media test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'IG media A',$2),($3,'IG media B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'viewer'),($5,$6,'owner')`,
      [accountA, ownerA, agentA, viewerA, accountB, ownerB]);
    igA = await addAccount(accountA, ownerA, `91${seed}`, 'test-only-token-a');
    igGone = await addAccount(accountA, ownerA, `92${seed}`, null, 'disconnected');
    igB = await addAccount(accountB, ownerB, `93${seed}`, 'test-only-token-b');
  });
  beforeEach(() => {
    vi.unstubAllEnvs();
    enable();
    graph.listMediaPage.mockReset();
    graph.onConnection.mockClear();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('an agent reads its own account’s posts with that account’s own token', async () => {
    graph.listMediaPage.mockResolvedValueOnce({ media: [post], next: 'QVFIUnext' });
    expect(await listPickerMedia(actor('agent'), igA)).toEqual({ media: [post], next: 'QVFIUnext' });
    expect(graph.listMediaPage).toHaveBeenCalledExactlyOnceWith(`91${seed}`, 'test-only-token-a', undefined);
    // The next page is read with the same account's token and the cursor.
    graph.listMediaPage.mockResolvedValueOnce({ media: [], next: null });
    await listPickerMedia(actor('agent'), igA, 'QVFIUnext');
    expect(graph.listMediaPage).toHaveBeenLastCalledWith(`91${seed}`, 'test-only-token-a', 'QVFIUnext');
  });

  it.each(['instagram_login', 'facebook_page', 'unified'])('asks the host of the account’s own connection kind: %s', async (kind) => {
    await owner.query("UPDATE instagram_accounts SET connection_kind=$2,facebook_page_id=CASE WHEN $2='facebook_page' THEN '123456' END WHERE id=$1", [igA, kind]);
    try {
      graph.listMediaPage.mockResolvedValueOnce({ media: [post], next: null }).mockResolvedValueOnce({ media: [post], next: 'c1' }).mockResolvedValueOnce({ media: [post], next: null });
      await listPickerMedia(actor('agent'), igA);
      await findPostByLink(actor('agent'), igA, 'instagram.com/p/DAbc_123');
      expect(graph.onConnection.mock.calls.map(([asked]) => asked)).toEqual([kind, kind, kind]);
    } finally { await owner.query("UPDATE instagram_accounts SET connection_kind='instagram_login',facebook_page_id=NULL WHERE id=$1", [igA]); }
  });

  it('refuses another workspace’s account, a viewer and a disconnected account before any Instagram call', async () => {
    expect(await codeOf(listPickerMedia(actor('owner'), igB))).toBe('not_found');
    expect(await codeOf(listPickerMedia(actor('agent'), randomUUID()))).toBe('not_found');
    expect(await codeOf(listPickerMedia(actor('agent'), 'not-a-uuid'))).toBe('not_found');
    expect(await codeOf(listPickerMedia(actor('viewer'), igA))).toBe('forbidden');
    expect(await codeOf(listPickerMedia(actor('agent'), igGone))).toBe('instagram_account_disconnected');
    expect(graph.listMediaPage).not.toHaveBeenCalled();
  });

  it('turns Meta failures into fixed codes and writes nothing', async () => {
    graph.listMediaPage.mockRejectedValueOnce(new MetaApiError('Meta API error: 401', { code: 190, httpStatus: 401 }));
    expect(await codeOf(listPickerMedia(actor('agent'), igA))).toBe('instagram_token_invalid');
    graph.listMediaPage.mockRejectedValueOnce(new MetaApiError('Meta API error: 500', { httpStatus: 500 }));
    expect(await codeOf(listPickerMedia(actor('agent'), igA))).toBe('meta_error');
    const row = (await owner.query('SELECT status, last_error_code FROM instagram_accounts WHERE id=$1', [igA])).rows[0];
    expect(row).toEqual({ status: 'active', last_error_code: null });
  });

  it('finds the post of a link by its code, page by page, and stops at the first match', async () => {
    const at = (id: string, code: string) => ({ ...post, id, permalink: `https://www.instagram.com/reel/${code}/` });
    graph.listMediaPage.mockResolvedValueOnce({ media: [at('1', 'DAother1'), post], next: 'c1' }).mockResolvedValueOnce({ media: [at('2', 'DAbc_123')], next: 'c2' });
    expect(await findPostByLink(actor('agent'), igA, 'instagram.com/p/DAbc_123/?igsh=x')).toEqual({ post: expect.objectContaining({ id: '2' }), flows: [] });
    expect(graph.listMediaPage.mock.calls).toEqual([[`91${seed}`, 'test-only-token-a', undefined], [`91${seed}`, 'test-only-token-a', 'c1']]);
    // Codes are case sensitive; a short account ends early.
    graph.listMediaPage.mockResolvedValueOnce({ media: [at('3', 'dabc_123')], next: null });
    expect(await findPostByLink(actor('agent'), igA, 'instagram.com/p/DAbc_123')).toEqual({ post: null, flows: [] });
  });

  it('reads at most 8 pages, and refuses a foreign address and another workspace’s account before any Instagram call', async () => {
    graph.listMediaPage.mockResolvedValue({ media: [post], next: 'more' });
    expect(await findPostByLink(actor('agent'), igA, 'instagram.com/tv/DAbc_123')).toEqual({ post: null, flows: [] });
    expect(graph.listMediaPage).toHaveBeenCalledTimes(8);
    graph.listMediaPage.mockClear();
    // Backlog 270: with the switch on it says why, too many posts or not a post of this account.
    vi.stubEnv('IG_COMMENT_SELLING_ENABLED', 'true');
    expect(await findPostByLink(actor('agent'), igA, 'm.instagram.com/shop/reels/DAbc_123')).toEqual({ post: null, flows: [], reason: 'too_old' });
    graph.listMediaPage.mockResolvedValueOnce({ media: [post], next: null });
    expect(await findPostByLink(actor('agent'), igA, 'instagram.com/p/DAbc_123')).toEqual({ post: null, flows: [], reason: 'not_this_account' });
    vi.stubEnv('IG_COMMENT_SELLING_ENABLED', '');
    graph.listMediaPage.mockClear();
    expect(await codeOf(findPostByLink(actor('agent'), igA, 'https://evil.example/p/DAbc_123'))).toBe('invalid_request');
    expect(await codeOf(findPostByLink(actor('owner'), igB, 'instagram.com/p/DAbc_123'))).toBe('not_found');
    expect(await codeOf(findPostByLink(actor('viewer'), igA, 'instagram.com/p/DAbc_123'))).toBe('forbidden');
    expect(graph.listMediaPage).not.toHaveBeenCalled();
    graph.listMediaPage.mockRejectedValueOnce(new MetaApiError('Meta API error: 401', { code: 190, httpStatus: 401 }));
    expect(await codeOf(findPostByLink(actor('agent'), igA, 'instagram.com/p/DAbc_123'))).toBe('instagram_token_invalid');
  });

  it('names the flows of the post from their published version, each kind of post choice as the engine decides it', async () => {
    vi.stubEnv('IG_CAPTION_CODE_ENABLED', 'true');
    const comment = (config: object) => ({ trigger_type: 'ig_comment', config });
    /** A flow with this published trigger; its draft has moved on to post 99 and to every other name. */
    const flow = async (trigger: { trigger_type: string; config: object }, o: { status?: string; extra?: object[]; account?: string; user?: string; published?: boolean } = {}) => {
      const account = o.account ?? accountA, by = o.user ?? ownerA;
      const { id } = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id) VALUES($1,$2,'F','ig_comment',$3,'instagram','start') RETURNING id::text`,
        [account, by, JSON.stringify({ post_scope: 'specific', media_ids: ['99'] })])).rows[0] as { id: string };
      if (o.published === false) return id;
      const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,$3,$4,$5,'start','{}','instagram','[]',$6) RETURNING id`, [account, id, trigger.trigger_type, JSON.stringify(trigger.config), JSON.stringify(o.extra ?? []), by])).rows[0].id;
      await owner.query('UPDATE flows SET status=$3,published_version_id=$2 WHERE id=$1', [id, version, o.status ?? 'active']);
      return id;
    };
    /** The flow's first comment run, which binds a "next post" to `media`. */
    const run = async (flowId: string, media: string) => {
      const contact = (await owner.query("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'C',$3) RETURNING id", [accountA, ownerA, `9190000000${media}`])).rows[0].id;
      await owner.query("INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,status,vars) VALUES($1,$2,$3,$4,'completed',$5)", [accountA, flowId, ownerA, contact, JSON.stringify({ ig_media_id: media })]);
    };
    const code = async (flowId: string, value: string, media: string) => owner.query(`INSERT INTO instagram_caption_code_bindings(account_id,flow_id,trigger_index,code,instagram_account_id,media_id)
      VALUES($1,$2,0,$3,$4,$5)`, [accountA, flowId, value, igA, media]);
    const next = { post_scope: 'next', next_after: '2026-12-01T00:00:00Z' };

    const specific = await flow(comment({ post_scope: 'specific', media_ids: ['16', '17'] }));
    const every = await flow(comment({ post_scope: 'any', include_keywords: ['price'] }));
    const settled = await flow(comment(next)), other = await flow(comment(next)), open = await flow(comment({ ...next, next_after: '2026-12-10T00:00:00Z' }));
    await run(settled, '17');
    await run(other, '16');
    const coded = await flow(comment({ post_scope: 'caption_code', caption_code: 'bxab12' })), waiting = await flow(comment({ post_scope: 'caption_code', caption_code: 'bxcd34' }));
    await code(coded, 'bxab12', '17');
    const further = await flow({ trigger_type: 'keyword', config: { keywords: ['x'] } }, { extra: [comment({ post_scope: 'any' }), comment({ post_scope: 'specific', media_ids: ['17'] })] });
    const stopped = await flow(comment({ post_scope: 'any', instagram_account_id: igA }), { status: 'paused' });
    // None of these: another post or account, any ad, never published, deleted, another workspace.
    await flow(comment({ post_scope: 'specific', media_ids: ['18'] }));
    await flow(comment({ post_scope: 'any', instagram_account_id: igGone }));
    await flow(comment({ post_scope: 'ad', any_ad: true }));
    await flow(comment({}), { published: false });
    await flow(comment({ post_scope: 'any' }), { status: 'archived' });
    await flow(comment({ post_scope: 'any' }), { account: accountB, user: ownerB });

    const at = (id: string, letter: string, day: string) => ({ ...post, id, permalink: `https://www.instagram.com/p/DAbc_${letter}/`, timestamp: `2026-12-${day}T09:00:00+0000` });
    graph.listMediaPage.mockResolvedValue({ media: [at('18', 'new', '20'), at('17', 'this', '12'), at('16', 'old', '05'), at('99', 'draft', '01')], next: null });
    const found = async (letter: string) => Object.fromEntries((await findPostByLink(actor('agent'), igA, `instagram.com/p/DAbc_${letter}`)).flows.map((f) => [f.id, f.fit]));
    const always = { [every]: 'every', [stopped]: 'every' };
    expect(await found('this')).toEqual({ ...always, [specific]: 'chosen', [settled]: 'chosen', [open]: 'chosen', [coded]: 'chosen', [further]: 'chosen' });
    expect(await found('old')).toEqual({ ...always, [specific]: 'chosen', [other]: 'chosen', [further]: 'every' });
    // The post of the drafts only; the code that waits for its post is on none.
    expect(await found('draft')).toEqual({ ...always, [further]: 'every' });
    expect(waiting).toBeTruthy();
    vi.stubEnv('IG_CAPTION_CODE_ENABLED', '');
    expect(await found('this')).not.toHaveProperty(coded);
  });

  it('refuses everything while Instagram is off', async () => {
    vi.stubEnv('INSTAGRAM_ENABLED', 'false');
    expect(await codeOf(listPickerMedia(actor('agent'), igA))).toBe('instagram_not_enabled');
    expect(graph.listMediaPage).not.toHaveBeenCalled();
  });
});
