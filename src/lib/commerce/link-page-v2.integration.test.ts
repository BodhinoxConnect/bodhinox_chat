import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v2.4-e1 on PostgreSQL: the link cap by switch and plan key, the sign-up block, and sign-ups kept in their own table only (never a
// contact, a tag or an opt-in; master plan section 10.1), tenancy, abuse limits and retention.
import { AuthError } from '@/lib/auth/errors';
import { PlanLimitError, getEntitlements } from '@/lib/billing/entitlements';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { getLinkPage, loadPublicLinkPage, saveLinkPage } from './link-page';
import { parseLinkPage, type LinkPageInput } from './link-page-rules';
import { submitLinkPageSignup } from './link-page-signup';
import { PUBLIC_SHOP_LIMITS } from './public-shop';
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
const knownContact = randomUUID(), otherContact = randomUUID();
let db: pg.Client;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const links = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `Link ${i}`, url: `https://example.com/${i}` }));
const input = (n: number, extra: Partial<LinkPageInput> = {}): LinkPageInput => ({ enabled: true, bio: 'Hi', links: links(n), featuredProductIds: [], ...extra });
const ip = () => `198.51.100.${Math.floor(Math.random() * 250)}-${randomUUID()}`;
const sign = (email: string, extra: Record<string, unknown> = {}, accountHandle = handle) =>
  submitLinkPageSignup(accountHandle, { email, consent: true, ...extra }, ip(), process.env);
const signups = (accountId = account) => q<{ email: string; name: string | null; typed_phone: string | null }>(
  'SELECT email, name, typed_phone FROM link_page_signups WHERE account_id=$1 ORDER BY created_at, email', [accountId]);
const contactCount = async () => Number((await q<{ n: string }>('SELECT count(*) AS n FROM contacts WHERE account_id=ANY($1::uuid[])', [all]))[0].n);
const prefsCount = async () => Number((await q<{ n: string }>('SELECT count(*) AS n FROM shop_email_prefs WHERE account_id=ANY($1::uuid[])', [all]))[0].n);
const setPlus = (on: boolean | null) => on === null
  ? q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [account])
  : q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email) VALUES ($1, $2::jsonb, '{}', 'link page test', 'ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [account, JSON.stringify({ link_page_plus: on })]);
const setBlock = (enabled: boolean, askPhone = false, accountId = account) =>
  q('UPDATE shop_link_page SET enabled=true, signup_enabled=$2, signup_ask_phone=$3 WHERE account_id=$1', [accountId, enabled, askPhone]);
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)('link page extras and sign-ups, on PostgreSQL (v2.4-e1)', { timeout: 180_000 }, () => {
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
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone,email) VALUES($1,$2,$3,'Known','14155550101','known@example.com'),($4,$5,$3,'Other','14155550102','shared@example.com')",
      [knownContact, account, owner, otherContact, other]);
    await q("INSERT INTO shop_link_page(account_id,enabled,links) VALUES($1,true,'[]'),($2,true,'[]')", [account, other]);
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    await setPlus(null);
    await q("UPDATE shop_link_page SET enabled=true, links='[]', signup_enabled=false, signup_title=NULL, signup_ask_phone=false WHERE account_id=ANY($1::uuid[])", [all]);
    await q("UPDATE shop_storefronts SET access_mode='open' WHERE account_id=ANY($1::uuid[])", [all]);
    await q('DELETE FROM link_page_signups WHERE account_id=ANY($1::uuid[])', [all]);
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

  it('switch off: the old cap, no sign-up anywhere, and stored sign-up settings are kept', async () => {
    expect(await refusal(saveLinkPage(asAdmin, input(13)))).toBeInstanceOf(StoreError);
    expect(() => parseLinkPage({ enabled: true, bio: null, links: links(13), featured_product_ids: [] })).toThrow(StoreError);
    await q('UPDATE shop_link_page SET links=$2::jsonb, signup_enabled=true, signup_title=$3, signup_ask_phone=true WHERE account_id=$1',
      [account, JSON.stringify(links(30)), 'Join us']);
    const pub = await loadPublicLinkPage(handle);
    expect(pub?.links).toHaveLength(12);
    expect(pub?.signup).toBe(null);
    const view = await getLinkPage(asAgent);
    expect(view.links).toHaveLength(12);
    expect(Object.keys(view).sort()).toEqual(['bio', 'enabled', 'featured_product_ids', 'links', 'url']);
    expect(await submitLinkPageSignup(handle, { email: 'a@example.com', consent: true }, ip(), {})).toBe(null);
    // A switch-off save (the parser drops `signup`) leaves the stored block untouched.
    await saveLinkPage(asAdmin, parseLinkPage({ enabled: true, bio: null, links: links(2), featured_product_ids: [], signup: { enabled: false, title: null, ask_phone: false } }));
    expect(await q('SELECT signup_enabled, signup_title, signup_ask_phone FROM shop_link_page WHERE account_id=$1', [account]))
      .toEqual([{ signup_enabled: true, signup_title: 'Join us', signup_ask_phone: true }]);
    expect(await signups()).toEqual([]);
  });

  it('switch on without the plan key: the plan refusal for more links or the block, and no form', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await setPlus(false);
    expect(await refusal(saveLinkPage(asAdmin, input(13)))).toBeInstanceOf(PlanLimitError);
    expect(await refusal(saveLinkPage(asAdmin, input(2, { signup: { enabled: true, title: null, askPhone: false } })))).toBeInstanceOf(PlanLimitError);
    await saveLinkPage(asAdmin, input(12, { signup: { enabled: false, title: 'Later', askPhone: true } }));
    await setBlock(true, true);
    await q('UPDATE shop_link_page SET links=$2::jsonb WHERE account_id=$1', [account, JSON.stringify(links(30))]);
    const view = await getLinkPage(asAgent);
    expect(view.max_links).toBe(12);
    expect(view.links).toHaveLength(12);
    expect(view.signup).toEqual({ available: false, enabled: true, title: 'Later', ask_phone: true });
    const pub = await loadPublicLinkPage(handle);
    expect([pub?.links.length, pub?.signup]).toEqual([12, null]);
    expect(await sign('a@example.com')).toBe(null);
    expect(await signups()).toEqual([]);
  });

  it('switch on with the plan key: 100 links, the block, and the database cap at 100', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    const saved = await saveLinkPage(asAdmin, input(100, { signup: { enabled: true, title: 'Join', askPhone: true } }));
    expect([saved.max_links, saved.links.length, saved.signup]).toEqual([100, 100, { available: true, enabled: true, title: 'Join', ask_phone: true }]);
    expect(() => parseLinkPage({ enabled: true, bio: null, links: links(101), featured_product_ids: [] }, { maxLinks: 100, signup: true })).toThrow(StoreError);
    await expect(q('UPDATE shop_link_page SET links=$2::jsonb WHERE account_id=$1', [account, JSON.stringify(links(101))])).rejects.toThrow(/shop_link_page_links_check/);
    const pub = await loadPublicLinkPage(handle);
    expect([pub?.links.length, pub?.signup]).toEqual([100, { title: 'Join', askPhone: true }]);
    const audit = await q<{ metadata: Record<string, unknown> }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.link_page_saved' ORDER BY created_at DESC LIMIT 1", [account]);
    expect(audit[0].metadata).toMatchObject({ links: 100, signup: true, ask_phone: true });
    expect(JSON.stringify(audit[0].metadata)).not.toContain('Join');
  });

  it('a sign-up is saved to its own table only: no contact, no opt-in, the same answer for a known address', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await setBlock(true, true);
    const [contactsBefore, prefsBefore] = [await contactCount(), await prefsCount()];
    expect(await sign(' New@Example.COM ', { name: 'Asha', phone: '+91 98765 43210' })).toEqual({ ok: true });
    expect(await sign('KNOWN@example.com', { name: 'Someone else' })).toEqual({ ok: true });
    expect(await sign('new@example.com', { name: 'Overwrite?' })).toEqual({ ok: true });
    expect(await signups()).toEqual([
      { email: 'new@example.com', name: 'Asha', typed_phone: '919876543210' },
      { email: 'known@example.com', name: 'Someone else', typed_phone: null },
    ]);
    expect([await contactCount(), await prefsCount()]).toEqual([contactsBefore, prefsBefore]);
    expect(await q('SELECT name, phone, email FROM contacts WHERE id=$1', [knownContact])).toEqual([{ name: 'Known', phone: '14155550101', email: 'known@example.com' }]);
    expect(await q('SELECT 1 FROM contact_tags WHERE account_id=$1', [account])).toEqual([]);
    // The phone is kept only while the page asks for one.
    await setBlock(true, false);
    await sign('third@example.com', { phone: '+91 98765 43211' });
    expect((await signups()).find((s) => s.email === 'third@example.com')?.typed_phone).toBe(null);
    // Concurrent repeats give one row.
    const both = await Promise.all([sign('race@example.com'), sign('RACE@example.com')]);
    expect(both).toEqual([{ ok: true }, { ok: true }]);
    expect((await signups()).filter((s) => s.email === 'race@example.com')).toHaveLength(1);
    // A honeypot hit writes nothing.
    expect(await sign('bot@example.com', { website: 'x' })).toEqual({ ok: true });
    expect((await signups()).some((s) => s.email === 'bot@example.com')).toBe(false);
    const view = await getLinkPage(asAgent);
    expect(view.signups_30d).toBe(4);
    expect(view.signups?.map((s) => s.email)).toContain('race@example.com');
  });

  it('answers null when the page, the block or the shop is closed', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await setBlock(false);
    expect(await sign('a@example.com')).toBe(null);
    await setBlock(true);
    await q('UPDATE shop_link_page SET enabled=false WHERE account_id=$1', [account]);
    expect(await sign('a@example.com')).toBe(null);
    await setBlock(true);
    await q("UPDATE shop_storefronts SET access_mode='coming_soon' WHERE account_id=$1", [account]);
    expect(await sign('a@example.com')).toBe(null);
    expect(await sign('a@example.com', {}, 'no-such-shop-xyz')).toBe(null);
    expect(await signups()).toEqual([]);
  });

  it('keeps workspaces apart', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await setBlock(true);
    await sign('shared@example.com', { name: 'From A' });
    expect(await q('SELECT name FROM contacts WHERE id=$1', [otherContact])).toEqual([{ name: 'Other' }]);
    expect(await signups(other)).toEqual([]);
    const seenByOther = await withTenant({ accountId: other, role: 'owner' },
      (tx) => tx.$queryRaw<unknown[]>`SELECT email FROM link_page_signups WHERE account_id=${account}::uuid`);
    expect(seenByOther).toEqual([]);
    expect((await withTenant(asAgent, (tx) => tx.$queryRaw<unknown[]>`SELECT email FROM link_page_signups`))).toHaveLength(1);
    // Agents read the block but cannot change it (RLS: admins write).
    const changed = await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_link_page SET signup_enabled=false WHERE account_id=${account}::uuid`).catch(() => 0);
    expect(changed).toBe(0);
    expect((await q<{ signup_enabled: boolean }>('SELECT signup_enabled FROM shop_link_page WHERE account_id=$1', [account]))[0].signup_enabled).toBe(true);
    // The app role cannot write sign-ups itself.
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`INSERT INTO link_page_signups(account_id,email,consent_at) VALUES (${account}::uuid,'x@example.com',now())`)).rejects.toThrow();
  });

  it('limits sign-ups per IP and per shop', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    await setBlock(true);
    const sameIp = ip();
    for (let i = 0; i < 5; i++) expect(await submitLinkPageSignup(handle, { email: `ip${i}@example.com`, consent: true }, sameIp)).toEqual({ ok: true });
    const err = await refusal(submitLinkPageSignup(handle, { email: 'ip5@example.com', consent: true }, sameIp));
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).status).toBe(429);
    expect((await signups()).some((s) => s.email === 'ip5@example.com')).toBe(false);

    // The other workspace's shop counter is fresh in this run.
    await setBlock(true, false, other);
    const limits = PUBLIC_SHOP_LIMITS.linkSignupShop as { maximum: number };
    const saved = limits.maximum;
    try {
      limits.maximum = 2;
      expect(await sign('cap1@example.com', {}, otherHandle)).toEqual({ ok: true });
      expect(await sign('cap2@example.com', {}, otherHandle)).toEqual({ ok: true });
      const capped = await refusal(sign('cap3@example.com', {}, otherHandle));
      expect((capped as AuthError).status).toBe(429);
      expect((await signups(other)).map((s) => s.email)).toEqual(['cap1@example.com', 'cap2@example.com']);
    } finally {
      limits.maximum = saved;
    }
  });

  it('the retention sweep deletes sign-ups older than a year and keeps newer ones', async () => {
    await q(`INSERT INTO link_page_signups(account_id,email,consent_at,created_at) VALUES
      ($1,'old@example.com',now()-interval '400 days',now()-interval '400 days'),($1,'new@example.com',now(),now()-interval '10 days')`, [account]);
    await runDataRetentionSweep().catch(() => undefined);
    expect((await signups()).map((s) => s.email)).toEqual(['new@example.com']);
    expect(await q('SELECT 1 FROM contacts WHERE id=$1', [knownContact])).toHaveLength(1);
  });
});
