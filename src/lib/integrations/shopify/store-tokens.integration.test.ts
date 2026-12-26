import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

// B02 part 0 on PostgreSQL: Shopify access that expires. Shopify is a small stand-in that follows its documented rules: one pair per
// store, an exchange ends the lasting token and may be repeated, a renewal token works until its successor has been used.
const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getShopifyStore, loadShopifyToken, saveShopifyStore, ShopifyTokenUnavailableError, stopShopifyStore } from './store';
import { resetShopifyTokenUpkeepForTests, scheduleShopifyTokenUpkeep } from './token-upkeep';

const account = randomUUID(), adminId = randomUUID(), agentId = randomUUID();
const asAdmin: TenantContext = { accountId: account, userId: adminId, role: 'owner' };
const shop = `tok-${String(Date.now()).slice(-8)}.myshopify.com`;
const HOUR = 3_600_000;
let owner: pg.Client;

type Row = { access_token_enc: string | null; refresh_token_enc: string | null; access_token_expires_at: Date | null; refresh_token_expires_at: Date | null;
  token_exchange_started_at: Date | null; reconnect_required_at: Date | null };
const row = async (): Promise<Row> => (await owner.query('SELECT * FROM shopify_stores WHERE account_id=$1', [account])).rows[0];
const alerts = async () => (await owner.query('SELECT user_id::text AS user_id, type, title, body, link FROM notifications WHERE account_id=$1', [account])).rows;

class FakeShopify {
  lasting: string | null = 'lasting-1';
  pair: { access: string; refresh: string } | null = null;
  previous: string | null = null;
  grants = 0;
  requests: string[] = [];
  /** Handles the next token request, then loses its answer. */
  loseAnswer = false;
  /** A fixed answer to token requests, given without doing anything. */
  answer: (() => Response) | null = null;
  gate: Promise<void> | null = null;

  private json(): Response {
    return Response.json({ access_token: this.pair!.access, refresh_token: this.pair!.refresh, expires_in: 3600, refresh_token_expires_in: 7_776_000, scope: 'read_orders' });
  }
  private next(): Response {
    this.previous = this.pair?.refresh ?? null;
    this.pair = { access: `access-${++this.grants}`, refresh: `refresh-${this.grants}` };
    return this.json();
  }
  readonly fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/graphql.json')) {
      this.requests.push('probe');
      const token = (init.headers as Record<string, string>)['x-shopify-access-token'];
      return token === this.lasting || token === this.pair?.access ? Response.json({ data: { shop: { id: 'gid' } } }) : new Response('{}', { status: 401 });
    }
    const body = new URLSearchParams(String(init.body));
    const refresh = body.get('grant_type') === 'refresh_token';
    this.requests.push(refresh ? 'refresh' : 'exchange');
    if (this.gate) await this.gate;
    if (this.answer) return this.answer();
    let response: Response;
    if (refresh) {
      const used = body.get('refresh_token');
      if (used === this.pair?.refresh) response = this.next();
      else if (used && used === this.previous) response = this.json();
      else response = Response.json({ error: 'invalid_grant' }, { status: 401 });
    } else {
      const used = body.get('subject_token');
      if (used === this.lasting) { this.lasting = null; response = this.next(); }
      else if (used === 'lasting-1' && this.pair && this.grants === 1) response = this.json();
      else response = Response.json({ error: 'invalid_subject_token' }, { status: 400 });
    }
    if (this.loseAnswer) { this.loseAnswer = false; throw new TypeError('socket hang up'); }
    return response;
  }) as unknown as typeof fetch;
}

let shopify: FakeShopify;
const load = () => loadShopifyToken(account, { fetchImpl: shopify.fetch });
/** What the daily job does. */
const exchange = () => loadShopifyToken(account, { exchange: true, fetchImpl: shopify.fetch });
const token = (accessToken: string) => ({ shop, accessToken });
/** A store with an expiring pair whose access token ends in `minutes`. */
async function expiringStore(minutes: number) {
  shopify.lasting = null;
  shopify.pair = { access: 'access-0', refresh: 'refresh-0' };
  await withTenant(asAdmin, (tx) => saveShopifyStore(tx, account, { shop, accessToken: 'access-0', scopes: ['read_orders'],
    renewal: { refreshToken: 'refresh-0', accessExpiresAt: new Date(Date.now() + minutes * 60_000), refreshExpiresAt: new Date(Date.now() + 80 * 24 * HOUR) } }));
}
const lastingStore = () => withTenant(asAdmin, (tx) => saveShopifyStore(tx, account, { shop, accessToken: 'lasting-1', scopes: ['read_orders'] }));

describe.skipIf(!db)('Shopify access that expires, on PostgreSQL', { timeout: 120_000 }, () => {
  const logged: string[] = [];
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Tok', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminId, agentId]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tok',$2)", [account, adminId]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent')", [account, adminId, agentId]);
  });
  beforeEach(async () => {
    vi.stubEnv('SHOPIFY_API_KEY', 'fixture-key');
    vi.stubEnv('SHOPIFY_API_SECRET', 'test-only-secret');
    vi.stubEnv('SHOPIFY_EXPIRING_TOKENS_ENABLED', 'true');
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); });
    logged.length = 0;
    shopify = new FakeShopify();
    resetShopifyTokenUpkeepForTests();
    await owner.query('DELETE FROM shopify_stores WHERE account_id=$1', [account]);
    await owner.query('DELETE FROM notifications WHERE account_id=$1', [account]);
    await owner.query('DELETE FROM jobs WHERE tenant_id=$1', [account]);
  });
  afterEach(() => {
    // Whatever happened: no token, renewal token or app secret in a log line.
    expect(logged.join('\n')).not.toMatch(/lasting-|access-\d|refresh-\d|test-only-secret/);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=$1', [account]);
      await owner.query('DELETE FROM accounts WHERE id=$1', [account]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminId, agentId]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('with the switch off a lasting token is used as it is: no request, no change to the store', async () => {
    vi.stubEnv('SHOPIFY_EXPIRING_TOKENS_ENABLED', '');
    await lastingStore();
    const before = await row();
    expect(await load()).toEqual(token('lasting-1'));
    expect(await exchange()).toEqual(token('lasting-1'));
    expect(shopify.requests).toEqual([]);
    expect(await row()).toEqual(before);
    expect([before.refresh_token_enc, before.access_token_expires_at, before.token_exchange_started_at]).toEqual([null, null, null]);
    expect(await scheduleShopifyTokenUpkeep(Date.now(), true)).toBe(0);
  });

  it('exchanges a lasting token once and saves the pair encrypted', async () => {
    await lastingStore();
    // Reading alone never starts it.
    expect(await load()).toEqual(token('lasting-1'));
    expect(await exchange()).toEqual(token('access-1'));
    expect(await exchange()).toEqual(token('access-1'));
    expect(await load()).toEqual(token('access-1'));
    expect(shopify.requests).toEqual(['exchange']);
    const saved = await row();
    expect([decrypt(saved.access_token_enc!), decrypt(saved.refresh_token_enc!)]).toEqual(['access-1', 'refresh-1']);
    expect(JSON.stringify(saved)).not.toMatch(/access-1|refresh-1/);
    expect(saved.token_exchange_started_at).toBeNull();
    expect(saved.access_token_expires_at!.getTime() - Date.now()).toBeGreaterThan(0.9 * HOUR);
    expect(saved.refresh_token_expires_at!.getTime() - Date.now()).toBeGreaterThan(89 * 24 * HOUR);
  });

  it('asks again after a lost answer, also when the switch was turned off meanwhile, and gets the same pair', async () => {
    await lastingStore();
    shopify.loseAnswer = true;
    await expect(exchange()).rejects.toThrow(ShopifyTokenUnavailableError);
    const waiting = await row();
    expect([decrypt(waiting.access_token_enc!), waiting.token_exchange_started_at !== null, waiting.reconnect_required_at]).toEqual(['lasting-1', true, null]);
    vi.stubEnv('SHOPIFY_EXPIRING_TOKENS_ENABLED', '');
    expect(await load()).toEqual(token('access-1'));
    expect(shopify.requests).toEqual(['exchange', 'exchange']);
    expect((await row()).token_exchange_started_at).toBeNull();
  });

  it('two callers at once make one renewal and get the same token', async () => {
    await expiringStore(1);
    let release = () => {};
    shopify.gate = new Promise((resolve) => { release = resolve; });
    const both = [load(), load()];
    await vi.waitFor(() => expect(shopify.requests).toEqual(['refresh']));
    // The second one waits for the row, not for Shopify.
    await vi.waitFor(async () => expect((await owner.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%shopify_stores%FOR UPDATE%'")).rows[0].n).toBe(1), { timeout: 8_000 });
    release();
    expect(await Promise.all(both)).toEqual([token('access-1'), token('access-1')]);
    expect(shopify.requests).toEqual(['refresh']);
  });

  it('two callers at once make one exchange', async () => {
    await lastingStore();
    expect(await Promise.all([exchange(), exchange(), exchange()])).toEqual([token('access-1'), token('access-1'), token('access-1')]);
    expect(shopify.requests).toEqual(['exchange']);
  });

  it('keeps renewing with the switch off, and survives a lost renewal answer', async () => {
    vi.stubEnv('SHOPIFY_EXPIRING_TOKENS_ENABLED', '');
    await expiringStore(-10);
    shopify.loseAnswer = true;
    await expect(load()).rejects.toThrow(ShopifyTokenUnavailableError);
    expect(await load()).toEqual(token('access-1'));
    expect(decrypt((await row()).refresh_token_enc!)).toBe('refresh-1');
    await owner.query("UPDATE shopify_stores SET access_token_expires_at=now() WHERE account_id=$1", [account]);
    expect(await load()).toEqual(token('access-2'));
    expect(shopify.requests).toEqual(['refresh', 'refresh', 'refresh']);
  });

  it('uses a token that still has a few minutes while Shopify is away', async () => {
    await expiringStore(4);
    shopify.answer = () => new Response('', { status: 503 });
    expect(await load()).toEqual(token('access-0'));
    expect((await row()).reconnect_required_at).toBeNull();
  });

  it('a refused renewal stops the store cleanly: one alert per admin, no more requests, and connecting again ends it', async () => {
    await expiringStore(-10);
    shopify.pair = null;
    expect(await load()).toBeNull();
    expect(await load()).toBeNull();
    expect(shopify.requests).toEqual(['refresh']);
    const store = await withTenant(asAdmin, (tx) => getShopifyStore(tx, account));
    expect(store?.reconnect_required_at).toBeInstanceOf(Date);
    const told = await alerts();
    expect(told).toEqual([{ user_id: adminId, type: 'automation_notice', title: 'Connect your Shopify store again', body: expect.stringContaining('no longer accepts'),
      link: '/settings?tab=integrations' }]);
    expect(await scheduleShopifyTokenUpkeep(Date.now(), true)).toBe(0);
    await expiringStore(60);
    expect((await row()).reconnect_required_at).toBeNull();
    expect(await load()).toEqual(token('access-0'));
  });

  it('a wrong app key on this service never marks a store, and a missing key makes no request', async () => {
    await expiringStore(-10);
    shopify.answer = () => Response.json({ error: 'invalid_client' }, { status: 401 });
    await expect(load()).rejects.toThrow(ShopifyTokenUnavailableError);
    vi.stubEnv('SHOPIFY_API_SECRET', '');
    await expect(load()).rejects.toThrow(ShopifyTokenUnavailableError);
    expect(shopify.requests).toEqual(['refresh']);
    expect([(await row()).reconnect_required_at, await alerts()]).toEqual([null, []]);
  });

  it('a refused exchange keeps a lasting token that still works, and asks to connect again only when it does not', async () => {
    await lastingStore();
    shopify.answer = () => Response.json({ error: 'invalid_subject_token' }, { status: 400 });
    expect(await exchange()).toEqual(token('lasting-1'));
    expect(await load()).toEqual(token('lasting-1'));
    expect(shopify.requests).toEqual(['exchange', 'probe']);
    expect([(await row()).token_exchange_started_at, (await row()).reconnect_required_at]).toEqual([null, null]);
    shopify.lasting = null;
    expect(await exchange()).toBeNull();
    expect((await row()).reconnect_required_at).toBeInstanceOf(Date);
    expect(await alerts()).toHaveLength(1);
  });

  it('members cannot read the renewal token, and disconnecting or an older release writing the token removes it', async () => {
    await expiringStore(60);
    for (const column of ['refresh_token_enc', 'access_token_expires_at', 'token_exchange_started_at'])
      await expect(withTenant(asAdmin, (tx) => tx.$queryRawUnsafe(`SELECT ${column} FROM shopify_stores`))).rejects.toThrow(/permission denied/);
    // The release before this one knows only access_token_enc.
    await withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE shopify_stores SET access_token_enc='x' WHERE account_id=${account}::uuid`);
    expect(await row()).toMatchObject({ refresh_token_enc: null, access_token_expires_at: null, refresh_token_expires_at: null });
    await expiringStore(60);
    await withTenant({ accountId: account, role: 'owner' }, (tx) => stopShopifyStore(tx, account), getWorkerPrisma());
    expect(await row()).toMatchObject({ access_token_enc: null, refresh_token_enc: null, access_token_expires_at: null, refresh_token_expires_at: null });
    expect(await load()).toBeNull();
  });

  it('the worker renews a quiet store before its 90 days are over, exchanges lasting tokens only with the switch on, once a day each', async () => {
    const queued = async () => (await owner.query("SELECT id::text, type, tenant_id::text, payload, 1 AS attempts, max_attempts FROM jobs WHERE type='shopify.token_upkeep' AND tenant_id=$1", [account])).rows;
    await expiringStore(-HOUR);
    const mine = async (exchange: boolean) => (await getWorkerPrisma().$queryRaw<unknown[]>`
      SELECT 1 FROM crm_shopify_stores_for_token_upkeep(${exchange}::boolean) WHERE account_id=${account}::uuid`).length;
    expect(await mine(true)).toBe(0);
    await owner.query("UPDATE shopify_stores SET refresh_token_expires_at=now() + interval '29 days' WHERE account_id=$1", [account]);
    expect(await mine(false)).toBe(1);
    await expect(withTenant(asAdmin, (tx) => tx.$queryRaw`SELECT * FROM crm_shopify_stores_for_token_upkeep(true)`)).rejects.toThrow(/permission denied/);

    vi.stubEnv('SHOPIFY_EXPIRING_TOKENS_ENABLED', '');
    await scheduleShopifyTokenUpkeep(Date.now());
    await scheduleShopifyTokenUpkeep(Date.now(), true);
    const jobs = await queued();
    expect(jobs).toHaveLength(1);
    vi.stubGlobal('fetch', shopify.fetch);
    try { await handleJob({ ...jobs[0], lease_token: randomUUID() } as Job); } finally { vi.unstubAllGlobals(); }
    expect(shopify.requests).toEqual(['refresh']);
    expect(await mine(true)).toBe(0);

    await lastingStore();
    expect([await mine(false), await mine(true)]).toEqual([0, 1]);
    vi.stubEnv('SHOPIFY_EXPIRING_TOKENS_ENABLED', 'true');
    shopify.lasting = 'lasting-1';
    vi.stubGlobal('fetch', shopify.fetch);
    try { await handleJob({ ...jobs[0], lease_token: randomUUID() } as Job); } finally { vi.unstubAllGlobals(); }
    expect(shopify.requests).toEqual(['refresh', 'exchange']);
    expect((await row()).access_token_expires_at).toBeInstanceOf(Date);
  });
});
