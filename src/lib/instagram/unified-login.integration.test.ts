// Instagram API with Unified Login on a real PostgreSQL. Meta's answers are
// documented-shape fixtures (fetch is stubbed: no request leaves the test). Covers
// the connect upsert (kind 'unified', business id, configuration id, encrypted
// token, subscription on graph.facebook.com), the token staying out of the app
// role's view, the widened kind/Page/id checks, another workspace's live account
// being refused before any subscription, owner resolution for inbound webhooks,
// and disconnect.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';

import { disconnect, listInstagramAccounts } from './connection';
import { InstagramError } from './errors';
import { completeUnifiedLogin, connectUnifiedAccount, connectUnifiedAccounts, sealUnifiedPick, signUnifiedState, UNIFIED_TTL_MS } from './unified-login';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SUAT = 'EAAG-test-only-system-user-token';
const SECRET = 'test-only-meta-secret';
const CONFIG = '111222333';
const BUSINESS = '998877';
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
const igUser = `67${seed}`;
const NONCE = 'n'.repeat(40);
let owner: pg.Client;

const actor = (role: 'admin' | 'agent') => ({ accountId: accountA, userId: role === 'admin' ? adminA : agentA, role });
const asB = { accountId: accountB, userId: ownerB, role: 'owner' as const };
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof InstagramError ? e.code : String(e)));
const pgCode = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string }) => e.code ?? 'error');

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function meta() {
  fetchMock.mockImplementation(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/oauth/access_token')) return json({ access_token: SUAT, token_type: 'bearer' });
    if (url.pathname.endsWith('/debug_token'))
      return json({ data: { is_valid: true, scopes: ['instagram_basic', 'instagram_manage_messages', 'instagram_manage_comments'], expires_at: 0 } });
    if (url.pathname.endsWith('/me/assigned_instagram_accounts')) return json({ data: [{ id: igUser, username: 'unifiedshop' }] });
    if (url.pathname.endsWith('/me')) return json({ client_business_id: BUSINESS, id: '1' });
    if (url.pathname.endsWith('/subscribed_apps')) return json({ success: true });
    return json({ error: { message: 'unexpected', code: 100 } }, 400);
  });
}
const subscriptionCalls = () => fetchMock.mock.calls
  .filter(([url, init]) => String(url).includes('/subscribed_apps') && (init as RequestInit).method !== 'GET');
const stateFor = (a: { accountId: string; userId: string }) =>
  signUnifiedState(SECRET, { nonce: NONCE, accountId: a.accountId, userId: a.userId, expiresAt: Date.now() + UNIFIED_TTL_MS, configId: CONFIG });

const row = async () => (await owner.query(
  `SELECT id, status, access_token_enc, scopes, connection_kind, facebook_page_id, client_business_id, config_id, webhook_subscribed_at, token_expires_at
   FROM instagram_accounts WHERE account_id=$1 AND ig_user_id=$2`, [accountA, igUser])).rows[0];

function enable() {
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('META_APP_ID', '1659296118988721');
  vi.stubEnv('META_APP_SECRET_PRIMARY', SECRET);
  vi.stubEnv('INSTAGRAM_UNIFIED_CONFIG_ID', CONFIG);
  // A Unified-only deployment: no Instagram app.
  vi.stubEnv('INSTAGRAM_APP_ID', '');
  vi.stubEnv('INSTAGRAM_APP_SECRET', '');
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram API with Unified Login on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'IG test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, adminA, agentA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'UL A',$2),($3,'UL B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner')`,
      [accountA, ownerA, adminA, agentA, accountB, ownerB]);
  });
  beforeEach(() => {
    vi.unstubAllEnvs();
    enable();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, adminA, agentA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('only an admin completes the login; an agent is refused before any Meta call', async () => {
    meta();
    expect(await codeOf(completeUnifiedLogin(actor('agent'), { state: NONCE, cookieState: stateFor(actor('agent')), code: 'code-1' }))).toBe('forbidden');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('connects the one shared account: kind, business id, configuration id, encrypted token, subscription, far expiry', async () => {
    meta();
    const outcome = await completeUnifiedLogin(actor('admin'), { state: NONCE, cookieState: stateFor(actor('admin')), code: 'code-1' });
    expect(outcome).toHaveProperty('instagramAccountId');
    const stored = await row();
    expect(stored).toMatchObject({
      status: 'active', connection_kind: 'unified', facebook_page_id: null, client_business_id: BUSINESS, config_id: CONFIG,
    });
    expect(stored.access_token_enc).not.toContain(SUAT);
    expect(decrypt(stored.access_token_enc)).toBe(SUAT);
    expect(stored.scopes).toEqual(expect.arrayContaining(SCOPES));
    expect(stored.webhook_subscribed_at).not.toBeNull();
    expect(stored.token_expires_at.getTime()).toBeGreaterThan(Date.now() + 5 * 365 * 24 * 3600_000);
    expect(subscriptionCalls()).toHaveLength(1);
    expect(new URL(String(subscriptionCalls()[0][0])).host).toBe('graph.facebook.com');
    const audit = (await owner.query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='instagram.connect' AND resource_id=$2",
      [accountA, (outcome as { instagramAccountId: string }).instagramAccountId])).rows;
    expect(JSON.stringify(audit)).not.toContain('EAAG');
  });

  it('the member view carries the kind but no token, business id or configuration id', async () => {
    const views = await listInstagramAccounts(actor('agent'));
    const view = views.find((v) => v.igUserId === igUser)!;
    expect(view).toMatchObject({ connectionKind: 'unified', facebookPageId: null });
    expect(JSON.stringify(views)).not.toMatch(/EAAG|access_token|998877|111222333/);
  });

  it('inbound webhooks resolve the Unified account to its workspace through the worker role', async () => {
    const worker = new pg.Client({ connectionString: workerUrl });
    await worker.connect();
    try {
      const resolved = (await worker.query('SELECT account_id, instagram_account_id FROM crm_resolve_instagram_account($1)', [igUser])).rows;
      expect(resolved).toEqual([{ account_id: accountA, instagram_account_id: (await row()).id }]);
    } finally {
      await worker.end();
    }
  });

  it('the widened checks accept a unified row with or without a Page and refuse bad ids and unknown kinds', async () => {
    let n = 0;
    const insert = (kind: string, page: string | null, business: string | null, cfg: string | null) => owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,access_token_enc,scopes,connected_by_user_id,connection_kind,facebook_page_id,client_business_id,config_id)
       VALUES($1,$2,$3,'{}',$4,$5,$6,$7,$8)`, [accountB, `68${seed}${n++}`, encrypt('x'), ownerB, kind, page, business, cfg]);
    expect(await pgCode(insert('unified', null, BUSINESS, CONFIG))).toBeNull();
    expect(await pgCode(insert('unified', '7512345', BUSINESS, CONFIG))).toBeNull();
    expect(await pgCode(insert('unified', null, null, null))).toBeNull();
    expect(await pgCode(insert('unified', 'not-a-page', BUSINESS, CONFIG))).toBe('23514');
    expect(await pgCode(insert('unified', null, BUSINESS, 'abc'))).toBe('23514');
    expect(await pgCode(insert('unified', null, 'x1', CONFIG))).toBe('23514');
    expect(await pgCode(insert('unified_login', null, null, null))).toBe('23514');
    await owner.query('DELETE FROM instagram_accounts WHERE account_id=$1', [accountB]);
  });

  it('another workspace cannot take the account while it is held live, and nothing is subscribed', async () => {
    meta();
    expect(await codeOf(completeUnifiedLogin(asB, { state: NONCE, cookieState: stateFor(asB), code: 'code-1' }))).toBe('account_in_use');
    const pick = sealUnifiedPick({
      accountId: accountB, userId: ownerB, expiresAt: Date.now() + 60_000, token: SUAT, tokenExpiresAt: null, scopes: SCOPES,
      clientBusinessId: BUSINESS, configId: CONFIG, accounts: [{ id: igUser, username: 'unifiedshop' }],
    });
    expect(await codeOf(connectUnifiedAccount(asB, { pickCookie: pick, instagramUserId: igUser }))).toBe('account_in_use');
    expect(subscriptionCalls()).toHaveLength(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM instagram_accounts WHERE account_id=$1', [accountB])).rows[0].n).toBe(0);
  });

  it('a state signed for another admin or workspace is refused before any Meta call', async () => {
    meta();
    expect(await codeOf(completeUnifiedLogin(actor('admin'), { state: NONCE, cookieState: stateFor(asB), code: 'code-1' }))).toBe('state_mismatch');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disconnect removes the subscription on graph.facebook.com, clears the token and keeps the kind', async () => {
    meta();
    const view = await disconnect(actor('admin'), (await row()).id);
    expect(view.status).toBe('disconnected');
    const [url, init] = subscriptionCalls()[0] as [string, RequestInit];
    expect(new URL(url).host).toBe('graph.facebook.com');
    expect(url).toContain(`/${igUser}/subscribed_apps`);
    expect(init.method).toBe('DELETE');
    expect(await row()).toMatchObject({ status: 'disconnected', access_token_enc: null, connection_kind: 'unified' });
    // A disconnected account no longer resolves for inbound webhooks, and another workspace may now connect it.
    expect((await owner.query('SELECT * FROM crm_resolve_instagram_account($1)', [igUser])).rows).toEqual([]);
  });

  describe('several at once (v3.3-c), on a plan with room for 2', () => {
    const ids = Array.from({ length: 5 }, (_, i) => `69${seed}${i}`);
    const many = (instagramUserIds: string[]) => connectUnifiedAccounts(actor('admin'), {
      instagramUserIds,
      pickCookie: sealUnifiedPick({
        accountId: accountA, userId: adminA, expiresAt: Date.now() + 60_000, token: SUAT, tokenExpiresAt: null, scopes: SCOPES,
        clientBusinessId: BUSINESS, configId: CONFIG, accounts: ids.map((id) => ({ id, username: null })),
      }),
    });
    const outcomes = async (p: ReturnType<typeof many>) => (await p).map((r) => (r.ok ? 'ok' : r.code));
    const live = async () => (await owner.query(
      "SELECT ig_user_id FROM instagram_accounts WHERE account_id=$1 AND status<>'disconnected' ORDER BY ig_user_id", [accountA])).rows.map((r) => r.ig_user_id);
    beforeAll(async () => {
      await owner.query(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
        VALUES($1,'{}','{"instagram_accounts":2}','test','test@example.invalid')`, [accountA]);
    });
    beforeEach(async () => {
      meta();
      await owner.query('DELETE FROM instagram_accounts WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
    });

    it('connects the first 2 of 5 and asks Meta nothing for the rest; a held account still reconnects on the full plan', async () => {
      expect(await outcomes(many(ids))).toEqual(['ok', 'ok', 'limit_reached', 'limit_reached', 'limit_reached']);
      expect(await live()).toEqual(ids.slice(0, 2));
      expect(fetchMock.mock.calls.some(([url]) => ids.slice(2).some((id) => String(url).includes(id)))).toBe(false);
      expect(await outcomes(many([ids[1], ids[4]]))).toEqual(['ok', 'limit_reached']);
      expect(await live()).toEqual(ids.slice(0, 2));
    });

    it('two requests at the same time never pass the limit', async () => {
      expect(await outcomes(many([ids[0]]))).toEqual(['ok']);
      fetchMock.mockClear();
      // Room for 1 more. Neither subscribe is answered before both arrived, so both requests saw the room: only the check under the lock is left.
      const answer = fetchMock.getMockImplementation()!;
      let arrived = 0, open!: () => void;
      const bothArrived = new Promise<void>((resolve) => { open = resolve; });
      fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(url).includes('/subscribed_apps')) { if (++arrived === 2) open(); await bothArrived; }
        return answer(url, init);
      });
      const both = await Promise.all([outcomes(many(ids.slice(1, 3))), outcomes(many(ids.slice(3, 5)))]);
      expect(both.flat().sort()).toEqual(['limit_reached', 'limit_reached', 'limit_reached', 'ok']);
      const now = await live();
      expect(now).toHaveLength(2);
      // The one refused under the lock gives its own subscription up, and no other.
      const released = subscriptionCalls().filter(([, init]) => (init as RequestInit).method === 'DELETE').map(([url]) => String(url));
      expect(released).toHaveLength(1);
      expect(now.some((id) => released[0].includes(id))).toBe(false);
    });

    it('an account that is live in another workspace is refused, and the others connect', async () => {
      await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,access_token_enc,scopes,connected_by_user_id,connection_kind)
        VALUES($1,$2,$3,'{}',$4,'unified')`, [accountB, ids[0], encrypt('x'), ownerB]);
      expect(await outcomes(many(ids.slice(0, 3)))).toEqual(['account_in_use', 'ok', 'ok']);
      expect(await live()).toEqual(ids.slice(1, 3));
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes(ids[0]))).toBe(false);
    });
  });
});
