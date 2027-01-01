import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v2.4-e1 on PostgreSQL: the link cap by switch and plan key, the plan key on every plan, stored links kept across a switch
// rollback, and tenancy. No sign-up form in e1 (master plan section 10.1: it moves to e2, reusing f's public form).
import { PlanLimitError, getEntitlements } from '@/lib/billing/entitlements';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { getLinkPage, loadPublicLinkPage, saveLinkPage } from './link-page';
import { parseLinkPage, type LinkPageInput } from './link-page-rules';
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
const handle = `lp2-${account.slice(0, 8)}`, otherHandle = `lp2-${other.slice(0, 8)}`;
const asAdmin: Staff = { accountId: account, userId: admin, role: 'admin' };
const asAgent: Staff = { accountId: account, userId: agent, role: 'agent' };
let db: pg.Client;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const links = (n: number, tag = 'Link') => Array.from({ length: n }, (_, i) => ({ label: `${tag} ${i}`, url: `https://example.com/${tag.toLowerCase()}/${i}` }));
const input = (list: { label: string; url: string }[]): LinkPageInput => ({ enabled: true, bio: 'Hi', links: list, featuredProductIds: [] });
const stored = async (accountId = account) =>
  (await q<{ links: { label: string; url: string }[] }>('SELECT links FROM shop_link_page WHERE account_id=$1', [accountId]))[0].links;
const setPlus = (on: boolean | null) => on === null
  ? q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [account])
  : q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email) VALUES ($1, $2::jsonb, '{}', 'link page test', 'ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [account, JSON.stringify({ link_page_plus: on })]);
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)('link page extras, on PostgreSQL (v2.4-e1)', { timeout: 180_000 }, () => {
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
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent')", [account, admin, agent]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template,theme) VALUES($1,$2,true,'wellness','{}'),($3,$4,true,'wellness','{}')",
      [account, handle, other, otherHandle]);
    await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled,storefront_title) VALUES($1,'INR',0,true,'Veda'),($2,'INR',0,true,'Other')", [account, other]);
    await q("INSERT INTO shop_link_page(account_id,enabled,links) VALUES($1,true,'[]'),($2,true,'[]')", [account, other]);
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    await setPlus(null);
    await q("UPDATE shop_link_page SET enabled=true, links='[]' WHERE account_id=ANY($1::uuid[])", [all]);
    await q("UPDATE shop_storefronts SET access_mode='open' WHERE account_id=ANY($1::uuid[])", [all]);
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [all]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('turns link_page_plus on for every plan (owner decision)', async () => {
    const plans = await q<{ id: string; on: boolean | null }>("SELECT id, (features->>'link_page_plus')::boolean AS on FROM plans");
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.every((p) => p.on === true)).toBe(true);
    expect(await q("SELECT 1 FROM plan_versions WHERE NOT features ? 'link_page_plus'")).toEqual([]);
    expect((await withTenant({ accountId: account, role: 'owner' }, (tx) => getEntitlements(tx, account), getWorkerPrisma())).features.link_page_plus).toBe(true);
  });

  it('switch off: the old cap and the old answers', async () => {
    expect(await refusal(saveLinkPage(asAdmin, input(links(13))))).toBeInstanceOf(StoreError);
    expect(() => parseLinkPage({ enabled: true, bio: null, links: links(13), featured_product_ids: [] })).toThrow(StoreError);
    await q('UPDATE shop_link_page SET links=$2::jsonb WHERE account_id=$1', [account, JSON.stringify(links(30))]);
    expect((await loadPublicLinkPage(handle))?.links).toHaveLength(12);
    const view = await getLinkPage(asAgent);
    expect(view.links).toHaveLength(12);
    expect(Object.keys(view).sort()).toEqual(['bio', 'enabled', 'featured_product_ids', 'image', 'image_url', 'links', 'seo_description', 'seo_title', 'url']);
    const pub = await loadPublicLinkPage(handle);
    expect(Object.keys(pub!).sort()).toEqual(['bio', 'links', 'listing', 'products', 'shop']);
  });

  it('a page with 12 links or fewer is saved exactly as sent with the switch off', async () => {
    await saveLinkPage(asAdmin, input(links(3)));
    expect(await stored()).toEqual(links(3));
    await q('UPDATE shop_link_page SET links=$2::jsonb WHERE account_id=$1', [account, JSON.stringify(links(12))]);
    await saveLinkPage(asAdmin, input(links(2, 'New')));
    expect(await stored()).toEqual(links(2, 'New'));
  });

  it('switch on without the plan key: the plan refusal for more links', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await setPlus(false);
    expect(await refusal(saveLinkPage(asAdmin, input(links(13))))).toBeInstanceOf(PlanLimitError);
    await q('UPDATE shop_link_page SET links=$2::jsonb WHERE account_id=$1', [account, JSON.stringify(links(30))]);
    const view = await getLinkPage(asAgent);
    expect([view.max_links, view.links.length]).toEqual([12, 12]);
    expect((await loadPublicLinkPage(handle))?.links).toHaveLength(12);
  });

  it('switch on with the plan key: 100 links, and the database cap at 100', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    const saved = await saveLinkPage(asAdmin, input(links(100)));
    expect([saved.max_links, saved.links.length]).toEqual([100, 100]);
    expect(() => parseLinkPage({ enabled: true, bio: null, links: links(101), featured_product_ids: [] }, { maxLinks: 100 })).toThrow(StoreError);
    await expect(q('UPDATE shop_link_page SET links=$2::jsonb WHERE account_id=$1', [account, JSON.stringify(links(101))])).rejects.toThrow(/shop_link_page_links_check/);
    expect((await loadPublicLinkPage(handle))?.links).toHaveLength(100);
    const audit = await q<{ metadata: Record<string, unknown> }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.link_page_saved' ORDER BY created_at DESC LIMIT 1", [account]);
    expect(audit[0].metadata).toMatchObject({ links: 100 });
    expect(JSON.stringify(audit[0].metadata)).not.toContain('example.com');
  });

  it('keeps links 13 onwards when the switch is turned off and the page is saved again', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await saveLinkPage(asAdmin, input(links(100)));
    vi.unstubAllEnvs();
    // The card shows 12; the admin keeps 3 of them and saves.
    expect((await getLinkPage(asAdmin)).links).toEqual(links(12));
    const view = await saveLinkPage(asAdmin, input(links(3, 'Kept')));
    expect(view.links).toEqual([...links(3, 'Kept'), ...links(100).slice(12, 21)]);
    expect(await stored()).toEqual([...links(3, 'Kept'), ...links(100).slice(12)]);
    // The same when the plan loses the key while the switch is on.
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await saveLinkPage(asAdmin, input(links(100)));
    await setPlus(false);
    await saveLinkPage(asAdmin, input(links(1, 'Only')));
    expect(await stored()).toEqual([...links(1, 'Only'), ...links(100).slice(12)]);
    // Back on the key, every stored link shows again.
    await setPlus(null);
    expect((await getLinkPage(asAgent)).links).toHaveLength(89);
  });

  it('keeps workspaces apart', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await saveLinkPage(asAdmin, input(links(20)));
    expect(await stored(other)).toEqual([]);
    expect((await loadPublicLinkPage(otherHandle))?.links).toEqual([]);
    const seenByOther = await withTenant({ accountId: other, role: 'owner' },
      (tx) => tx.$queryRaw<unknown[]>`SELECT links FROM shop_link_page WHERE account_id=${account}::uuid`);
    expect(seenByOther).toEqual([]);
    // Agents read the page but cannot change it (RLS: admins write).
    const changed = await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_link_page SET links='[]'::jsonb WHERE account_id=${account}::uuid`).catch(() => 0);
    expect(changed).toBe(0);
    expect(await stored()).toHaveLength(20);
  });
});
