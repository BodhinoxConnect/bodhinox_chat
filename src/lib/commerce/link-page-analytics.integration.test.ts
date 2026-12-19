import { randomInt, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v2.4-e2 on PostgreSQL: click day counts (sequential and concurrent), only saved targets, the grid refresh (Graph mocked),
// its targets kept across a shifted set, the sweep's account list, one queued refresh per minute, the 72-hour rule, the web
// form block, the stats, retention, and tenancy and roles on the three new tables.
const h = vi.hoisted(() => ({ media: [] as unknown[] }));
vi.mock('@/lib/instagram/config', async (original) => ({ ...(await original<typeof import('@/lib/instagram/config')>()), instagramConfig: () => ({}) }));
vi.mock('@/lib/instagram/connection', async (original) => ({
  ...(await original<typeof import('@/lib/instagram/connection')>()),
  readToken: () => 'test-token',
}));
vi.mock('@/lib/instagram/graph', async (original) => ({
  ...(await original<typeof import('@/lib/instagram/graph')>()),
  listMediaPage: async () => ({ media: h.media, next: null }),
}));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { getLinkPageStats, resolveLinkPageClick } from './link-page-analytics';
import { loadPublicExtrasTx, refreshLinkPageGrid, saveLinkPageGrid } from './link-page-grid';
import { linkKey, productKey } from './link-page-keys';
import { StoreError } from './store-settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

type Staff = TenantContext & { userId: string };
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID();
const all = [account, other];
const handle = `lpa-${account.slice(0, 8)}`, otherHandle = `lpa-${other.slice(0, 8)}`;
const asAdmin: Staff = { accountId: account, userId: admin, role: 'admin' };
const asAgent: Staff = { accountId: account, userId: agent, role: 'agent' };
const igAccount = randomUUID(), product = randomUUID(), hidden = randomUUID(), form = randomUUID();
const formKey = `lpa${account.replace(/-/g, '').slice(0, 9)}`;
const MENU = 'https://example.com/menu';
let db: pg.Client;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const media = (n: number) => ({ id: `17900000${String(n).padStart(4, '0')}`, caption: null, mediaType: 'IMAGE', previewUrl: `https://cdn.test/${n}.jpg`,
  permalink: `https://www.instagram.com/p/${n}/`, timestamp: '2026-12-01T00:00:00.000Z', isReel: false });
const clicks = (accountId = account) => q<{ day: string; target_key: string; clicks: number }>(
  'SELECT day::text AS day, target_key, clicks FROM shop_link_page_clicks WHERE account_id=$1 ORDER BY day, target_key', [accountId]);
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)('link page grid and clicks, on PostgreSQL (v2.4-e2)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Link page', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, admin, agent]]);
    for (const id of all) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Link page account',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
      await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
        VALUES ($1, '{"storefront":true,"instagram":true}'::jsonb, '{}', 'link page test', 'ops@bodhinox.test')`, [id]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent')", [account, admin, agent]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template,theme) VALUES($1,$2,true,'wellness','{}'),($3,$4,true,'wellness','{}')",
      [account, handle, other, otherHandle]);
    await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled,storefront_title) VALUES($1,'INR',0,true,'Veda'),($2,'INR',0,true,'Other')", [account, other]);
    await q("INSERT INTO shop_products(id,account_id,name,status,slug,content_reviewed_at) VALUES($1,$3,'Tea','published','tea',now()),($2,$3,'Draft tea','draft',NULL,now())", [product, hidden, account]);
    await q("INSERT INTO instagram_accounts(id,account_id,ig_user_id,username,access_token_enc) VALUES($1,$2,$3,'veda','enc')", [igAccount, account, String(randomInt(1e9, 2e9))]);
    await q(`INSERT INTO web_forms(id,account_id,public_key,name,definition,status) VALUES($1,$2,$3,'Sign up','{}'::jsonb,'live')`, [form, account, formKey]);
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await q(`INSERT INTO shop_link_page(account_id,enabled,links,featured_product_ids) VALUES($1,true,$2::jsonb,$3::jsonb),($4,true,$2::jsonb,'[]')
      ON CONFLICT (account_id) DO UPDATE SET enabled=true, links=EXCLUDED.links, featured_product_ids=EXCLUDED.featured_product_ids`,
      [account, JSON.stringify([{ label: 'Menu', url: MENU }]), JSON.stringify([product]), other]);
    await q('DELETE FROM shop_link_page_clicks WHERE account_id=ANY($1::uuid[])', [all]);
    await q('DELETE FROM shop_link_page_grid WHERE account_id=ANY($1::uuid[])', [all]);
    await q('DELETE FROM shop_link_page_grid_settings WHERE account_id=ANY($1::uuid[])', [all]);
    await q("DELETE FROM jobs WHERE type='commerce.link_page_grid' AND tenant_id=ANY($1::uuid[])", [all]);
    h.media = Array.from({ length: 14 }, (_, i) => media(i));
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (db) {
      await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])", [all]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [all]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('counts sequential and concurrent clicks in one row per day and key', async () => {
    const key = linkKey(MENU);
    expect(await resolveLinkPageClick(handle, key, true)).toEqual({ target: MENU, internal: false });
    await resolveLinkPageClick(handle, key, true);
    await Promise.all([resolveLinkPageClick(handle, key, true), resolveLinkPageClick(handle, key, true)]);
    await resolveLinkPageClick(handle, key, false);
    expect((await clicks()).map((r) => [r.target_key, r.clicks])).toEqual([[key, 4]]);
    // Another day is another row.
    await q("INSERT INTO shop_link_page_clicks(account_id,day,target_key,clicks) VALUES($1,(now() AT TIME ZONE 'UTC')::date - 1,$2,3)", [account, key]);
    expect(await clicks()).toHaveLength(2);
    expect(await clicks(other)).toEqual([]);
  });

  it('resolves only what the owner saved, and counts nothing else', async () => {
    expect(await resolveLinkPageClick(handle, 'shop', true)).toEqual({ target: `/s/${handle}`, internal: true });
    expect(await resolveLinkPageClick(handle, productKey(product), true)).toEqual({ target: `/s/${handle}/p/tea`, internal: true });
    expect(await resolveLinkPageClick(handle, productKey(hidden), true)).toBeNull();
    expect(await resolveLinkPageClick(handle, linkKey('https://evil.example'), true)).toBeNull();
    expect(await resolveLinkPageClick(otherHandle, linkKey(MENU), true)).toEqual({ target: MENU, internal: false });
    expect((await clicks()).map((r) => r.target_key).sort()).toEqual([productKey(product), 'shop']);
    await q('UPDATE shop_link_page SET enabled=false WHERE account_id=$1', [account]);
    expect(await resolveLinkPageClick(handle, 'shop', true)).toBeNull();
    vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
    expect(await resolveLinkPageClick(otherHandle, linkKey(MENU), true)).toBeNull();
  });

  it('refreshes the grid, keeps targets of kept posts, drops the rest, and opens an untargeted post', async () => {
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} });
    expect(await refreshLinkPageGrid(account)).toBe('refreshed');
    const first = await q<{ media_id: string; position: number }>('SELECT media_id, position FROM shop_link_page_grid WHERE account_id=$1 ORDER BY position', [account]);
    expect(first.map((r) => r.media_id)).toEqual(h.media.slice(0, 12).map((m) => (m as { id: string }).id));
    const kept = media(5).id, dropped = media(0).id;
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: { [kept]: productKey(product), [dropped]: linkKey(MENU) } });
    expect(await resolveLinkPageClick(handle, `t-${media(1).id}`, true)).toEqual({ target: 'https://www.instagram.com/p/1/', internal: false });
    // A targeted tile's post key still opens the post (the page's fallback when the target stops resolving).
    expect(await resolveLinkPageClick(handle, `t-${kept}`, true)).toEqual({ target: `https://www.instagram.com/p/5/`, internal: false });
    h.media = Array.from({ length: 14 }, (_, i) => media(i + 3));
    await refreshLinkPageGrid(account);
    const rows = await q<{ media_id: string; target_key: string | null }>('SELECT media_id, target_key FROM shop_link_page_grid WHERE account_id=$1', [account]);
    expect(rows).toHaveLength(12);
    expect(rows.find((r) => r.media_id === dropped)).toBeUndefined();
    expect(rows.find((r) => r.media_id === kept)?.target_key).toBe(productKey(product));
    const [s] = await q<{ refreshed_at: Date | null; error_code: string | null }>('SELECT refreshed_at, error_code FROM shop_link_page_grid_settings WHERE account_id=$1', [account]);
    expect(s.refreshed_at).not.toBeNull();
    expect(s.error_code).toBeNull();
  });

  it('refuses targets that are not a current link or a published product, and another workspace\'s account', async () => {
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} });
    await refreshLinkPageGrid(account);
    const id = media(0).id;
    for (const key of [linkKey('https://gone.example'), productKey(hidden)]) {
      const error = await refusal(saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: { [id]: key } }));
      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).detail).toEqual({ field: `targets.${id}` });
    }
    const foreign = await refusal(saveLinkPageGrid({ ...asAdmin, accountId: other }, { enabled: true, instagramAccountId: igAccount, targets: {} }));
    expect((foreign as StoreError).code).toBe('not_found');
  });

  it('lists only enabled workspaces with an account for the sweep, and queues one refresh per minute on save', async () => {
    const listed = async () => (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM crm_accounts_for_link_page_grid()`)
      .map((r) => r.account_id).filter((id) => (all as string[]).includes(id));
    expect(await listed()).toEqual([]);
    const now = Date.now();
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} }, now);
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} }, now);
    expect(await listed()).toEqual([account]);
    expect(await q("SELECT 1 FROM jobs WHERE type='commerce.link_page_grid' AND tenant_id=$1", [account])).toHaveLength(1);
    await saveLinkPageGrid(asAdmin, { enabled: false, instagramAccountId: igAccount, targets: {} }, now + 120_000);
    expect(await listed()).toEqual([]);
    expect(await q("SELECT 1 FROM jobs WHERE type='commerce.link_page_grid' AND tenant_id=$1", [account])).toHaveLength(1);
    const [audit] = await q<{ metadata: Record<string, unknown> }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.link_page_grid_saved' ORDER BY created_at DESC LIMIT 1", [account]);
    expect(audit.metadata).toMatchObject({ enabled: false, instagram: true, targets: 0 });
  });

  it('shows the grid only within 72 hours of a refresh, and the chosen form only while it is live and web forms are on', async () => {
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, webFormId: form, targets: {} });
    await refreshLinkPageGrid(account);
    const extras = () => withTenant({ accountId: account, role: 'owner' }, (tx) => loadPublicExtrasTx(tx, account), getWorkerPrisma());
    const fresh = await extras();
    expect(fresh.grid).toHaveLength(12);
    expect(fresh.grid[0]).toMatchObject({ key: `t-${media(0).id}`, external: true });
    expect(fresh.formKey).toBe(formKey);
    await q("UPDATE shop_link_page_grid_settings SET refreshed_at=now() - interval '73 hours' WHERE account_id=$1", [account]);
    expect((await extras()).grid).toEqual([]);
    await q("UPDATE web_forms SET status='closed' WHERE id=$1", [form]);
    expect((await extras()).formKey).toBeNull();
    await q("UPDATE web_forms SET status='live' WHERE id=$1", [form]);
    vi.stubEnv('WEB_FORMS_ENABLED', '');
    expect((await extras()).formKey).toBeNull();
  });

  it('opens the post instead of a 404 when a tile\'s saved link is removed or its product goes off sale', async () => {
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} });
    await refreshLinkPageGrid(account);
    const toLink = media(0).id, toProduct = media(1).id;
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: { [toLink]: linkKey(MENU), [toProduct]: productKey(product) } });
    const extras = () => withTenant({ accountId: account, role: 'owner' }, (tx) => loadPublicExtrasTx(tx, account), getWorkerPrisma());
    const before = (await extras()).grid;
    expect(before[0]).toMatchObject({ key: linkKey(MENU), external: true });
    expect(before[1]).toMatchObject({ key: productKey(product), external: false });
    await q("UPDATE shop_link_page SET links='[]'::jsonb, featured_product_ids='[]'::jsonb WHERE account_id=$1", [account]);
    await q("UPDATE shop_products SET status='draft' WHERE id=$1", [product]);
    try {
      const after = (await extras()).grid;
      expect(after[0]).toMatchObject({ key: `t-${toLink}`, external: true });
      expect(after[1]).toMatchObject({ key: `t-${toProduct}`, external: true });
      expect(await resolveLinkPageClick(handle, after[0].key, true)).toEqual({ target: 'https://www.instagram.com/p/0/', internal: false });
      expect(await resolveLinkPageClick(handle, after[1].key, true)).toEqual({ target: 'https://www.instagram.com/p/1/', internal: false });
    } finally {
      await q("UPDATE shop_products SET status='published' WHERE id=$1", [product]);
    }
  });

  it('hides the previous account\'s posts after a switch, also when the new account\'s refresh fails', async () => {
    const second = randomUUID();
    await q("INSERT INTO instagram_accounts(id,account_id,ig_user_id,username,access_token_enc) VALUES($1,$2,$3,'veda2','enc')", [second, account, String(randomInt(2e9, 3e9))]);
    try {
      await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} });
      await refreshLinkPageGrid(account);
      const extras = () => withTenant({ accountId: account, role: 'owner' }, (tx) => loadPublicExtrasTx(tx, account), getWorkerPrisma());
      expect((await extras()).grid).toHaveLength(12);
      // Saving the same account again keeps the grid.
      await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} });
      expect((await extras()).grid).toHaveLength(12);
      await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: second, targets: {} });
      expect((await extras()).grid).toEqual([]);
      await q("UPDATE instagram_accounts SET status='disconnected' WHERE id=$1", [second]);
      expect(await refreshLinkPageGrid(account)).toBe('instagram_disconnected');
      expect((await extras()).grid).toEqual([]);
      const [s] = await q<{ refreshed_at: Date | null; error_code: string | null }>('SELECT refreshed_at, error_code FROM shop_link_page_grid_settings WHERE account_id=$1', [account]);
      expect(s).toEqual({ refreshed_at: null, error_code: 'instagram_disconnected' });
    } finally {
      await q('UPDATE shop_link_page_grid_settings SET instagram_account_id=NULL WHERE account_id=$1', [account]);
      await q('DELETE FROM instagram_accounts WHERE id=$1', [second]);
    }
  });

  it('shows no grid and calls nobody once the plan loses Instagram', async () => {
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} });
    await refreshLinkPageGrid(account);
    await q(`UPDATE account_entitlement_overrides SET features='{"storefront":true,"instagram":false}'::jsonb WHERE account_id=$1`, [account]);
    try {
      const extras = await withTenant({ accountId: account, role: 'owner' }, (tx) => loadPublicExtrasTx(tx, account), getWorkerPrisma());
      expect(extras.grid).toEqual([]);
      expect(await refreshLinkPageGrid(account)).toBe('no_feature');
    } finally {
      await q(`UPDATE account_entitlement_overrides SET features='{"storefront":true,"instagram":true}'::jsonb WHERE account_id=$1`, [account]);
    }
  });

  it('reports clicks per day and target with current labels', async () => {
    await resolveLinkPageClick(handle, linkKey(MENU), true);
    await resolveLinkPageClick(handle, productKey(product), true);
    await resolveLinkPageClick(handle, productKey(product), true);
    await q("INSERT INTO shop_link_page_clicks(account_id,day,target_key,clicks) VALUES($1,(now() AT TIME ZONE 'UTC')::date - 10,'shop',5)", [account]);
    const week = await getLinkPageStats(asAgent, 7);
    expect(week.total).toBe(3);
    expect(week.targets).toEqual([
      { key: productKey(product), kind: 'product', label: 'Tea', clicks: 2 },
      { key: linkKey(MENU), kind: 'link', label: 'Menu', clicks: 1 },
    ]);
    const month = await getLinkPageStats(asAgent, 30);
    expect(month.total).toBe(8);
    expect(month.days).toHaveLength(2);
    expect((await getLinkPageStats({ accountId: other, role: 'owner' }, 90)).total).toBe(0);
  });

  it('keeps every workspace to its own rows, lets only admins change choices and only the worker count', async () => {
    await saveLinkPageGrid(asAdmin, { enabled: true, instagramAccountId: igAccount, targets: {} });
    await refreshLinkPageGrid(account);
    await resolveLinkPageClick(handle, 'shop', true);
    const seenByOther = await withTenant({ accountId: other, role: 'owner' }, async (tx) => [
      ...(await tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_link_page_clicks WHERE account_id=${account}::uuid`),
      ...(await tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_link_page_grid WHERE account_id=${account}::uuid`),
      ...(await tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_link_page_grid_settings WHERE account_id=${account}::uuid`),
    ]);
    expect(seenByOther).toEqual([]);
    const id = media(0).id;
    const agentTarget = await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_link_page_grid SET target_key=${linkKey(MENU)} WHERE account_id=${account}::uuid AND media_id=${id}`).catch(() => 0);
    const agentSettings = await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_link_page_grid_settings SET enabled=false WHERE account_id=${account}::uuid`).catch(() => 0);
    expect([agentTarget, agentSettings]).toEqual([0, 0]);
    const adminTarget = await withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE shop_link_page_grid SET target_key=${linkKey(MENU)} WHERE account_id=${account}::uuid AND media_id=${id}`);
    expect(adminTarget).toBe(1);
    const adminPreview = await refusal(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE shop_link_page_grid SET preview_url='https://evil.test/x' WHERE account_id=${account}::uuid`));
    expect(String(adminPreview)).toMatch(/permission denied/i);
    const adminRefresh = await refusal(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE shop_link_page_grid_settings SET refreshed_at=now() WHERE account_id=${account}::uuid`));
    expect(String(adminRefresh)).toMatch(/permission denied/i);
    const appCount = await refusal(withTenant(asAdmin, (tx) => tx.$executeRaw`INSERT INTO shop_link_page_clicks(account_id,day,target_key,clicks) VALUES (${account}::uuid, current_date, 'shop', 1)`));
    expect(String(appCount)).toMatch(/permission denied/i);
  });

  it('deletes clicks older than 400 days in the retention sweep, and keeps newer ones and other workspaces\'', async () => {
    await q(`INSERT INTO shop_link_page_clicks(account_id,day,target_key,clicks) VALUES
      ($1,(now() AT TIME ZONE 'UTC')::date - 401,'shop',1), ($1,(now() AT TIME ZONE 'UTC')::date - 399,'shop',2), ($2,(now() AT TIME ZONE 'UTC')::date - 10,'shop',3)`, [account, other]);
    await runDataRetentionSweep();
    expect((await clicks()).map((r) => r.clicks)).toEqual([2]);
    expect((await clicks(other)).map((r) => r.clicks)).toEqual([3]);
  });
});
