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
import { shopifyConfig } from './config';
import { connectShopifyStore } from './connect';
import { getShopifyStore, loadShopifyToken, saveShopifyStore, ShopifyStoreError, ShopifyTokenUnavailableError, stopShopifyStore } from './store';
import { resetShopifyTokenUpkeepForTests, scheduleShopifyTokenUpkeep } from './token-upkeep';
import { processShopifyWebhook } from './webhooks';

const other = randomUUID(), otherId = randomUUID();
const account = randomUUID(), adminId = randomUUID(), agentId = randomUUID();
const asAdmin: TenantContext = { accountId: account, userId: adminId, role: 'owner' };
const asOther: TenantContext = { accountId: other, userId: otherId, role: 'owner' };
const seed = String(Date.now()).slice(-8);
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
  /** A fixed answer to the read that tests a token. */
  probe: (() => Response) | null = null;
  revoked = 0;

  private json(): Response {
    return Response.json({ access_token: this.pair!.access, refresh_token: this.pair!.refresh, expires_in: 3600, refresh_token_expires_in: 7_776_000, scope: 'read_orders' });
  }
  private next(): Response {
    this.previous = this.pair?.refresh ?? null;
    this.pair = { access: `access-${++this.grants}`, refresh: `refresh-${this.grants}` };
    return this.json();
  }
  readonly fetch = (async (url: string, init: RequestInit) => {
    if (String(init.body).includes('appUninstall')) {
      this.revoked++; this.lasting = this.pair = this.previous = null;
      return Response.json({ data: { appUninstall: { userErrors: [] } } });
    }
    if (url.endsWith('/graphql.json')) {
      this.requests.push('probe');
      if (this.probe) return this.probe();
      const token = (init.headers as Record<string, string>)['x-shopify-access-token'];
      return token === this.lasting || token === this.pair?.access ? Response.json({ data: { shop: { id: 'gid' } } }) : new Response('{}', { status: 401 });
    }
    const body = new URLSearchParams(String(init.body));
    const refresh = body.get('grant_type') === 'refresh_token';
    this.requests.push(body.has('code') ? 'code' : refresh ? 'refresh' : 'exchange');
    if (this.gate) await this.gate;
    if (this.answer) return this.answer();
    let response: Response;
    if (body.has('code')) {
      response = this.next();
      // A new connection retires every other renewal token at once.
      this.previous = null;
    } else if (refresh) {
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
const connect = (ctx: TenantContext = asAdmin, to = shop) =>
  connectShopifyStore(ctx, { config: { ...shopifyConfig()!, scopes: ['read_orders'] }, shop: to, code: 'test-code', fetchImpl: shopify.fetch });
/** Shopify's next token answers wait until the returned function is called. */
function holdShopify(): () => void {
  let release = () => {};
  shopify.gate = new Promise((resolve) => { release = resolve; });
  return () => { shopify.gate = null; release(); };
}
/** Fails fast instead of waiting for a lock that a hanging request holds. */
const soon = <T>(work: Promise<T>): Promise<T> =>
  Promise.race([work, new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('still waiting for Shopify')), 5_000); })]);
/** `n` transactions wait for the shop's token lock. */
const waiting = (n: number) => vi.waitFor(async () => expect((await owner.query(
  "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock%'")).rows[0].n).toBe(n), { timeout: 8_000 });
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
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Tok', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminId, agentId, otherId]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tok',$2),($3,'Tok 2',$4)", [account, adminId, other, otherId]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [account, adminId, agentId, other, otherId]);
  });
  beforeEach(async () => {
    vi.stubEnv('SHOPIFY_API_KEY', 'fixture-key');
    vi.stubEnv('SHOPIFY_API_SECRET', 'test-only-secret');
    vi.stubEnv('SHOPIFY_EXPIRING_TOKENS_ENABLED', 'true');
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); });
    logged.length = 0;
    shopify = new FakeShopify();
    resetShopifyTokenUpkeepForTests();
    await owner.query('DELETE FROM shopify_stores WHERE account_id=ANY($1::uuid[])', [[account, other]]);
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
      await owner.query('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:tok-${seed}-%`]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminId, agentId, otherId]]);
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
    const release = holdShopify();
    const both = [load(), load()];
    await vi.waitFor(() => expect(shopify.requests).toEqual(['refresh']));
    // The second one waits for the first, not for Shopify.
    await waiting(1);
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

  it('webhooks go on while a renewal hangs', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    await expiringStore(1);
    const release = holdShopify();
    const renewal = load();
    await vi.waitFor(() => expect(shopify.requests).toEqual(['refresh']));
    try {
      const deliver = (topic: string, body: Record<string, unknown>) => soon(processShopifyWebhook({ topic, shop, webhookId: `tok-${seed}-${topic.replace('/', '-')}`, body }));
      expect(await deliver('orders/paid', { id: 1, name: '#1', currency: 'INR', total_price: '5.00' })).toBe('recorded');
      expect(await deliver('checkouts/create', { token: 'ck1', phone: `+9193${seed}1` })).toBe('recorded');
      expect(await deliver('refunds/create', { id: 5, order_id: 1 })).toBe('queued');
    } finally { release(); }
    expect(await renewal).toEqual(token('access-1'));
  });

  it('a disconnect during a renewal wins, whatever Shopify answers after it', async () => {
    const answers: [string, (() => Response) | null][] = [['a new pair', null], ['a refusal', () => Response.json({ error: 'invalid_grant' }, { status: 401 })],
      ['trouble', () => new Response('', { status: 503 })]];
    for (const [name, answer] of answers) {
      shopify = new FakeShopify();
      shopify.answer = answer;
      await expiringStore(4);
      const release = holdShopify();
      const renewal = load();
      await vi.waitFor(() => expect(shopify.requests, name).toEqual(['refresh']));
      try {
        expect(await soon(processShopifyWebhook({ topic: 'app/uninstalled', shop, webhookId: `tok-${seed}-${name.replaceAll(' ', '-')}`, body: {} })), name).toBe('uninstalled');
      } finally { release(); }
      expect(await renewal, name).toBeNull();
      expect(await row(), name).toMatchObject({ access_token_enc: null, refresh_token_enc: null, access_token_expires_at: null, reconnect_required_at: null });
    }
    expect(await alerts()).toEqual([]);
  });

  it('connecting the same shop again waits for a renewal or exchange, and its pair is the one that stays', async () => {
    for (const [start, ask, request] of [[() => expiringStore(1), load, 'refresh'], [lastingStore, exchange, 'exchange']] as const) {
      shopify = new FakeShopify();
      await start();
      const release = holdShopify();
      const renewal = ask();
      await vi.waitFor(() => expect(shopify.requests).toEqual([request]));
      const again = connect();
      try { await waiting(1); } finally { release(); }
      expect(await Promise.all([renewal, again])).toEqual([token('access-1'), { accessToken: 'access-2', scopes: ['read_orders'], complete: true }]);
      expect(shopify.requests).toEqual([request, 'code']);
      expect(decrypt((await row()).refresh_token_enc!)).toBe(shopify.pair!.refresh);
      expect(await load()).toEqual(token('access-2'));
    }
  });

  it('a renewal or exchange waits for a connection of the same shop, then uses its token', async () => {
    for (const [start, ask] of [[() => expiringStore(1), load], [lastingStore, exchange]] as const) {
      shopify = new FakeShopify();
      await start();
      const release = holdShopify();
      const again = connect();
      await vi.waitFor(() => expect(shopify.requests).toEqual(['code']));
      const renewal = ask();
      try { await waiting(1); } finally { release(); }
      expect(await Promise.all([again, renewal])).toEqual([{ accessToken: 'access-1', scopes: ['read_orders'], complete: true }, token('access-1')]);
      expect(shopify.requests).toEqual(['code']);
      expect(decrypt((await row()).refresh_token_enc!)).toBe(shopify.pair!.refresh);
    }
  });

  it('never writes an older answer over a token saved meanwhile without the lock (the release before this one)', async () => {
    for (const answer of [null, () => Response.json({ error: 'invalid_grant' }, { status: 401 })]) {
      shopify = new FakeShopify();
      await expiringStore(1);
      shopify.answer = answer;
      const release = holdShopify();
      const renewal = load();
      await vi.waitFor(() => expect(shopify.requests).toEqual(['refresh']));
      try {
        await soon(withTenant(asAdmin, (tx) => saveShopifyStore(tx, account, { shop, accessToken: 'lasting-2', scopes: ['read_orders'] })));
      } finally { release(); }
      expect(await renewal).toEqual(token('lasting-2'));
      expect(await row()).toMatchObject({ refresh_token_enc: null, access_token_expires_at: null, reconnect_required_at: null });
    }
    expect(await alerts()).toEqual([]);
  });

  it('gives up after ten seconds of waiting for another process, without asking Shopify', async () => {
    await expiringStore(1);
    await owner.query('BEGIN');
    try {
      await owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`shopify-token:${shop}`]);
      const [renewal, connection] = await Promise.allSettled([load(), connect()]);
      expect(renewal).toMatchObject({ status: 'rejected', reason: { name: 'ShopifyTokenUnavailableError', refused: false } });
      expect(connection.status).toBe('rejected');
    } finally { await owner.query('ROLLBACK'); }
    expect(shopify.requests).toEqual([]);
  });

  it('tells a clear refusal from no answer, and connecting another shop finishes after either', async () => {
    const cases: [() => Response, boolean][] = [[() => Response.json({ error: 'invalid_client' }, { status: 401 }), true], [() => new Response('', { status: 402 }), true],
      [() => new Response('', { status: 503 }), false], [() => new Response('', { status: 403 }), false]];
    for (const [answer, refused] of cases) {
      await expiringStore(-10);
      shopify.answer = answer;
      await expect(load()).rejects.toMatchObject({ name: 'ShopifyTokenUnavailableError', refused });
      expect((await row()).access_token_enc).not.toBeNull();
    }
    shopify.answer = null;
    expect(await connect(asAdmin, `tok2-${seed}.myshopify.com`)).toEqual({ accessToken: 'access-1', scopes: ['read_orders'], complete: true });
    expect(await withTenant(asAdmin, (tx) => getShopifyStore(tx, account))).toMatchObject({ shop_domain: `tok2-${seed}.myshopify.com`, uninstalled_at: null });
    expect((await owner.query('SELECT uninstalled_at, access_token_enc FROM shopify_stores WHERE account_id=$1 AND shop_domain=$2', [account, shop])).rows)
      .toEqual([{ uninstalled_at: expect.any(Date), access_token_enc: null }]);
  });

  it('keeps the token when Shopify refuses our address, and goes on once the address is allowed', async () => {
    await lastingStore();
    shopify.answer = () => Response.json({ error: 'invalid_subject_token' }, { status: 400 });
    shopify.probe = () => Response.json({ errors: 'This request is not allowed.' }, { status: 403 });
    await expect(exchange()).rejects.toMatchObject({ refused: false });
    expect(await row()).toMatchObject({ access_token_enc: expect.any(String), reconnect_required_at: null });
    expect(await alerts()).toEqual([]);
    shopify.answer = shopify.probe = null;
    expect(await load()).toEqual(token('access-1'));
  });

  it('keeps the existing connection when a second workspace is refused, also when both connect at once', async () => {
    await expiringStore(60);
    await expect(connect(asOther)).rejects.toMatchObject({ reason: 'connected_elsewhere' });
    expect([shopify.requests, shopify.revoked]).toEqual([[], 0]);
    expect(await load()).toEqual(token('access-0'));

    await owner.query('DELETE FROM shopify_stores WHERE account_id=$1', [account]);
    const release = holdShopify();
    const first = connect();
    await vi.waitFor(() => expect(shopify.requests).toEqual(['code']));
    const second = connect(asOther).catch((error: unknown) => error);
    try { await waiting(1); } finally { release(); }
    expect(await first).toEqual({ accessToken: 'access-1', scopes: ['read_orders'], complete: true });
    expect(await second).toBeInstanceOf(ShopifyStoreError);
    expect([shopify.requests, shopify.revoked]).toEqual([['code'], 0]);
    expect(await load()).toEqual(token('access-1'));
  });

  it('a shop connected again with fewer permissions keeps working, a new one is uninstalled again', async () => {
    const strict = () => connectShopifyStore(asAdmin, { config: { ...shopifyConfig()!, scopes: ['read_orders', 'read_products'] }, shop, code: 'test-code', fetchImpl: shopify.fetch });
    await expiringStore(1);
    expect(await strict()).toEqual({ accessToken: 'access-1', scopes: ['read_orders'], complete: false });
    expect([shopify.revoked, await load()]).toEqual([0, token('access-1')]);
    await owner.query('DELETE FROM shopify_stores WHERE account_id=$1', [account]);
    expect(await strict()).toBeNull();
    expect([shopify.revoked, await row()]).toEqual([1, undefined]);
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
