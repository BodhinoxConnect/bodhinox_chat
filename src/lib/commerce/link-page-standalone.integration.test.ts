import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// fix-h on PostgreSQL: the link page without a shop. Claiming an address and a clash, when the page shows (plan, switch, shop,
// suspension, a row saved before fix-h), its clicks and counts, and tenancy and roles.
// Backlog 307: the page's own search and sharing fields, and who can open its picture. Storage is not under test: a library
// object streams a few bytes.
const jar = vi.hoisted(() => ({ cookies: {} as Record<string, string> }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (jar.cookies[name] ? { name, value: jar.cookies[name] } : undefined) }),
  headers: async () => new Headers({ host: 'app.example.test' }),
}));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  getMedia: vi.fn(async () => ({ object: { Body: { transformToWebStream: () => new Blob(['img']).stream() } }, contentType: 'image/png' })),
  getMediaRange: vi.fn(async () => ({ contentType: 'video/mp4', size: 3, part: { body: new Blob(['vi']).stream(), length: 2, contentRange: 'bytes 0-1/3' } })),
}));

import { GET as media } from '@/app/api/public/store/[handle]/media/[mediaId]/route';
import { getEntitlements, PlanLimitError } from '@/lib/billing/entitlements';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { assertDirectObjectChange, prepareLibraryDelete } from '@/lib/inbox/media-library';
import { getLinkPage, loadPublicLinkPage, loadStandaloneLinkPage, saveLinkPage } from './link-page';
import { getLinkPageStats, resolveLinkPageClick } from './link-page-analytics';
import { linkKey, productKey } from './link-page-keys';
import { parseLinkPage, type LinkPageInput } from './link-page-rules';
import { resolvePublicShop } from './public-shop';
import { parseDraftAction, runDraftAction } from './shop-drafts';
import { previewCookieName, previewToken } from './shop-preview-token';
import { openPreview } from './shop-preview-visit';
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
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID(), product = randomUUID();
const all = [account, other];
const handle = `lps-${account.slice(0, 8)}`, otherHandle = `lps-${other.slice(0, 8)}`;
const asAdmin: Staff = { accountId: account, userId: admin, role: 'admin' };
const asAgent: Staff = { accountId: account, userId: agent, role: 'agent' };
const asOther: Staff = { accountId: other, userId: owner, role: 'owner' };
const MENU = 'https://example.com/menu', OTHER_LINK = 'https://example.com/other';
let db: pg.Client;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const input = (extra: Partial<LinkPageInput> = {}): LinkPageInput =>
  ({ enabled: true, bio: 'Hi', links: [{ label: 'Menu', url: MENU }], featuredProductIds: [], ...extra });
const plan = (features: Record<string, boolean>, accountId = account) =>
  q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email) VALUES ($1, $2::jsonb, '{}', 'link page test', 'ops@bodhinox.test')
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [accountId, JSON.stringify(features)]);
const switchOn = () => vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
const switchOff = () => vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
const site = async (accountId = account) =>
  (await q<{ handle: string; published: boolean }>('SELECT handle, published FROM shop_storefronts WHERE account_id=$1', [accountId]))[0] ?? null;
const row = async (accountId = account) =>
  (await q<{ enabled: boolean; published: boolean }>('SELECT enabled, published FROM shop_link_page WHERE account_id=$1', [accountId]))[0] ?? null;
const clicks = () => q<{ account_id: string; target_key: string; clicks: number }>(
  'SELECT account_id, target_key, clicks FROM shop_link_page_clicks WHERE account_id=ANY($1::uuid[])', [all]);
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error);
const storeRefusal = async (p: Promise<unknown>) => {
  const error = await refusal(p);
  expect(error).toBeInstanceOf(StoreError);
  return { code: (error as StoreError).code, field: (error as StoreError).detail?.field };
};

const picture = randomUUID(), logo = randomUUID(), foreignPicture = randomUUID(), pdf = randomUUID(), removed = randomUUID();
// Backlog 302: the gallery's files.
const video = randomUUID(), webm = randomUUID(), svg = randomUUID(), unlisted = randomUUID(), foreignVideo = randomUUID();
const galleryOn = () => vi.stubEnv('LINK_PAGE_GALLERY_ENABLED', 'true');
const galleryOff = () => vi.stubEnv('LINK_PAGE_GALLERY_ENABLED', '');
const items = (...ids: string[]) => ids.map((id) => ({ id, alt: null }));
const storedGallery = async (accountId = account) => (await q<{ gallery: unknown }>('SELECT gallery FROM shop_link_page WHERE account_id=$1', [accountId]))[0]?.gallery;
const videoStatus = async (id = video, at = handle) =>
  (await media(new Request('https://app.example.test/x', { headers: { range: 'bytes=0-1' } }), { params: Promise.resolve({ handle: at, mediaId: id }) })).status;
const pictureStatus = async (id = picture, at = handle) =>
  (await media(new Request('https://app.example.test/x'), { params: Promise.resolve({ handle: at, mediaId: id }) })).status;
const OWN = { image: `media:${picture}`, seo_title: 'Tea links', seo_description: 'All our teas' };
const EMPTY = { image: null, seo_title: null, seo_description: null };

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)('link page without a shop, on PostgreSQL (fix-h)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Link page', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, admin, agent]]);
    for (const id of all) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Veda Clinic',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent')", [account, admin, agent]);
    await q("INSERT INTO shop_products(id,account_id,name,status,slug,content_reviewed_at) VALUES($1,$2,'Tea','published','tea',now())", [product, account]);
    for (const [id, workspace, name, type, deleted] of [[picture, account, 'share.png', 'image/png', null], [logo, account, 'logo.png', 'image/png', null], [pdf, account, 'list.pdf', 'application/pdf', null],
      [removed, account, 'old.png', 'image/png', new Date()], [foreignPicture, other, 'other.png', 'image/png', null]])
      await q(`INSERT INTO media_objects(id,account_id,uploaded_by,bucket,object_key,content_type,byte_size,deleted_at) VALUES($1,$2::uuid,$3,'chat-media','account-' || $2::text || '/library/' || $4::text,$5,3,$6)`,
        [id, workspace, owner, name, type, deleted]);
    for (const [id, workspace, name, type, listed] of [[video, account, 'brew.mp4', 'video/mp4', true], [webm, account, 'brew.webm', 'video/webm', true], [svg, account, 'x.svg', 'image/svg+xml', true],
      [unlisted, account, 'chat.png', 'image/png', false], [foreignVideo, other, 'theirs.mp4', 'video/mp4', true]])
      await q(`INSERT INTO media_objects(id,account_id,uploaded_by,bucket,object_key,content_type,byte_size,in_library,original_name) VALUES($1,$2::uuid,$3,'chat-media','account-' || $2::text || '/library/' || $4::text,$5,3,$6,$4)`,
        [id, workspace, owner, name, type, listed]);
    await q('UPDATE media_objects SET in_library=true WHERE id=ANY($1::uuid[])', [[picture, logo, pdf, foreignPicture]]);
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    jar.cookies = {};
    switchOn();
    for (const table of ['shop_link_page_clicks', 'shop_link_page', 'shop_storefronts']) await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [all]);
    await q("UPDATE account_subscriptions SET status='active' WHERE account_id=ANY($1::uuid[])", [all]);
    for (const id of all) await plan({ storefront: false, link_page: true }, id);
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

  it('publishes a page without a shop and claims its address', async () => {
    expect(await getLinkPage(asAdmin)).toMatchObject({ enabled: false, url: null, handle: null, handle_suggestion: 'veda-clinic', shop_published: false, standalone_allowed: true });
    // Turned on without an address: refused, nothing written.
    expect(await storeRefusal(saveLinkPage(asAdmin, input()))).toEqual({ code: 'invalid_handle', field: 'handle' });
    expect([await site(), await row()]).toEqual([null, null]);

    const saved = await saveLinkPage(asAdmin, input({ handle, featuredProductIds: [product] }));
    expect(saved).toMatchObject({ enabled: true, handle, handle_suggestion: null, shop_published: false, standalone_allowed: true });
    expect(saved.url).toMatch(new RegExp(`/s/${handle}/links$`));
    expect(await site()).toEqual({ handle, published: false });
    expect(await row()).toEqual({ enabled: true, published: true });
    const [audit] = await q<{ metadata: Record<string, unknown> }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.link_page_saved' ORDER BY created_at DESC LIMIT 1", [account]);
    expect(audit.metadata).toEqual({ enabled: true, links: 1, featured: 1, handle_claimed: true });

    const page = await loadStandaloneLinkPage(handle);
    expect(page).toMatchObject({ bio: 'Hi', links: [{ label: 'Menu', url: MENU }], products: [], standalone: true, shop: { name: 'Veda Clinic', handle, logoUrl: null } });
    // The shop stays closed.
    expect(await loadPublicLinkPage(handle)).toBeNull();
    expect(await resolvePublicShop(handle)).toBeNull();

    // Turned off again: gone, and the address is kept.
    expect((await saveLinkPage(asAdmin, input({ enabled: false }))).url).toBeNull();
    expect(await row()).toEqual({ enabled: false, published: false });
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await site()).toEqual({ handle, published: false });
  });

  it('shows only an https logo, and opens a product tile as its post', async () => {
    await saveLinkPage(asAdmin, input({ handle }));
    await q(`UPDATE shop_storefronts SET theme='{"logo":"https://cdn.example.com/logo.png"}'::jsonb WHERE account_id=$1`, [account]);
    const page = await loadStandaloneLinkPage(handle, async () => ({
      grid: [{ mediaId: '1', previewUrl: 'https://cdn.test/1.jpg', key: productKey(product), external: false }, { mediaId: '2', previewUrl: 'https://cdn.test/2.jpg', key: linkKey(MENU), external: true }],
      formKey: 'abcdefabcdef',
    }));
    expect(page?.shop.logoUrl).toBe('https://cdn.example.com/logo.png');
    expect(page?.extras).toEqual({ formKey: 'abcdefabcdef', grid: [
      { mediaId: '1', previewUrl: 'https://cdn.test/1.jpg', key: 't-1', external: true }, { mediaId: '2', previewUrl: 'https://cdn.test/2.jpg', key: linkKey(MENU), external: true }] });
  });

  it('refuses an address another workspace has, and never renames one', async () => {
    await saveLinkPage(asAdmin, input({ handle }));
    expect(await storeRefusal(saveLinkPage(asOther, input({ handle })))).toEqual({ code: 'handle_taken', field: 'handle' });
    expect([await site(other), await row(other)]).toEqual([null, null]);
    expect(await site()).toEqual({ handle, published: false });

    expect(await storeRefusal(saveLinkPage(asAdmin, input({ handle: `${handle}-2`, bio: 'New' })))).toEqual({ code: 'invalid', field: 'handle' });
    expect(await site()).toEqual({ handle, published: false });
    expect((await getLinkPage(asAgent)).bio).toBe('Hi');
    // Sending the address it has is fine.
    await saveLinkPage(asAdmin, input({ handle, bio: 'New' }));
    expect((await getLinkPage(asAgent)).bio).toBe('New');
  });

  it('a draft claims no address, and a taken one does not refuse it', async () => {
    await saveLinkPage(asOther, input({ handle: otherHandle }));
    for (const wanted of [handle, otherHandle]) {
      expect(await saveLinkPage(asAdmin, input({ enabled: false, handle: wanted, bio: wanted }))).toMatchObject({ enabled: false, bio: wanted, handle: null, url: null });
      expect(await site()).toBeNull();
      expect(await row()).toEqual({ enabled: false, published: false });
    }
  });

  it('a plan without link_page claims no address, and saves as before', async () => {
    for (const storefront of [false, true]) {
      await plan({ storefront, link_page: false });
      for (const extra of [{ handle }, {}]) {
        expect(await saveLinkPage(asAdmin, input(extra))).toMatchObject({ enabled: true, handle: null, url: null, standalone_allowed: false });
        expect(await site()).toBeNull();
      }
    }
  });

  it('two saves at once claim one address', async () => {
    const results = await Promise.allSettled([saveLinkPage(asAdmin, input({ handle })), saveLinkPage(asAdmin, input({ handle: `${handle}-b` }))]);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(failed).toHaveLength(1);
    // 'conflict' when they overlap, 'invalid' (a rename) when one finished first.
    expect(['conflict', 'invalid']).toContain((failed[0].reason as StoreError).code);
    expect(await q('SELECT 1 FROM shop_storefronts WHERE account_id=$1', [account])).toHaveLength(1);
  });

  it('follows the plan and the shop', async () => {
    await saveLinkPage(asAdmin, input({ handle }));
    await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
    // A published shop on a plan without the online store: the page alone.
    expect(await loadStandaloneLinkPage(handle)).toMatchObject({ standalone: true });
    expect(await loadPublicLinkPage(handle)).toBeNull();
    expect(await getLinkPage(asAdmin)).toMatchObject({ shop_published: false });
    // Not on the plan.
    await plan({ storefront: false, link_page: false });
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await getLinkPage(asAdmin)).toMatchObject({ url: null, standalone_allowed: false });
    // The shop is open: it owns the page.
    await plan({ storefront: true, link_page: true });
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await loadPublicLinkPage(handle)).toMatchObject({ links: [{ label: 'Menu', url: MENU }] });
    expect((await loadPublicLinkPage(handle))?.standalone).toBeUndefined();
    expect(await getLinkPage(asAdmin)).toMatchObject({ shop_published: true });
    // A "coming soon" shop keeps its lock screen.
    await q("UPDATE shop_storefronts SET access_mode='coming_soon' WHERE account_id=$1", [account]);
    expect(await loadPublicLinkPage(handle)).toBeNull();
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await resolveLinkPageClick(handle, linkKey(MENU), true)).toBeNull();
  });

  it.each(['password', 'coming_soon'])('a %s shop keeps its link page hidden after an unpublish and a plan lapse', async (mode) => {
    await saveLinkPage(asAdmin, input({ handle }));
    // An address claimed for the page alone is open.
    expect(await loadStandaloneLinkPage(handle)).toMatchObject({ standalone: true });
    await q('UPDATE shop_storefronts SET published=true, access_mode=$2 WHERE account_id=$1', [account, mode]);
    const hidden = async () => {
      expect(await loadStandaloneLinkPage(handle)).toBeNull();
      expect(await resolveLinkPageClick(handle, linkKey(MENU), true)).toBeNull();
      expect(await getLinkPage(asAdmin)).toMatchObject({ url: null, shop_locked: true });
    };
    await plan({ storefront: false, link_page: true });
    await hidden();
    await plan({ storefront: true, link_page: true });
    await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
    await hidden();
    await q("UPDATE shop_storefronts SET access_mode='open' WHERE account_id=$1", [account]);
    expect(await loadStandaloneLinkPage(handle)).toMatchObject({ standalone: true });
  });

  it('switch off: nothing new is read, written or shown', async () => {
    switchOff();
    const view = await saveLinkPage(asAdmin, input({ handle }));
    expect(Object.keys(view).sort()).toEqual(['bio', 'enabled', 'featured_product_ids', 'image', 'image_url', 'links', 'seo_description', 'seo_title', 'url']);
    expect(view.url).toBeNull();
    expect(await site()).toBeNull();
    expect(await row()).toEqual({ enabled: true, published: false });
    const [audit] = await q<{ metadata: Record<string, unknown> }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.link_page_saved' ORDER BY created_at DESC LIMIT 1", [account]);
    expect(audit.metadata).toEqual({ enabled: true, links: 1, featured: 0 });

    switchOn();
    await saveLinkPage(asAdmin, input({ handle }));
    switchOff();
    await saveLinkPage(asAdmin, input({ enabled: false }));
    // Turning the page off takes the choice back; turning it on again does not make it public by itself when the switch returns.
    expect(await row()).toEqual({ enabled: false, published: false });
    await saveLinkPage(asAdmin, input());
    expect(await row()).toEqual({ enabled: true, published: false });
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await resolveLinkPageClick(handle, linkKey(MENU), true)).toBeNull();
    expect(await clicks()).toEqual([]);
    switchOn();
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    // An edit that leaves the page on keeps the choice.
    await saveLinkPage(asAdmin, input());
    switchOff();
    await saveLinkPage(asAdmin, input({ bio: 'Edited' }));
    expect(await row()).toEqual({ enabled: true, published: true });
  });

  it('a page turned on before fix-h stays private until it is saved again', async () => {
    await q('INSERT INTO shop_storefronts(account_id,handle,published) VALUES($1,$2,false)', [account, handle]);
    await q("INSERT INTO shop_link_page(account_id,enabled,links) VALUES($1,true,'[]')", [account]);
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await getLinkPage(asAdmin)).toMatchObject({ enabled: true, url: null, handle });
    await saveLinkPage(asAdmin, input());
    expect(await loadStandaloneLinkPage(handle)).not.toBeNull();
    expect((await getLinkPage(asAdmin)).url).toMatch(new RegExp(`/s/${handle}/links$`));
  });

  it('hides the page of a suspended workspace', async () => {
    await saveLinkPage(asAdmin, input({ handle }));
    await q("UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1", [account]);
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await resolveLinkPageClick(handle, linkKey(MENU), true)).toBeNull();
    expect(await clicks()).toEqual([]);
  });

  it('sends a click to a saved link and counts it; shop, product and foreign keys lead nowhere', async () => {
    await saveLinkPage(asAdmin, input({ handle, featuredProductIds: [product] }));
    await saveLinkPage(asOther, input({ handle: otherHandle, links: [{ label: 'Other', url: OTHER_LINK }] }));
    for (const key of ['shop', productKey(product), linkKey(OTHER_LINK)]) expect(await resolveLinkPageClick(handle, key, true), key).toBeNull();
    expect(await clicks()).toEqual([]);
    expect(await resolveLinkPageClick(handle, linkKey(MENU), true)).toEqual({ target: MENU, internal: false });
    expect(await resolveLinkPageClick(handle, linkKey(MENU), async (id) => id !== account)).toEqual({ target: MENU, internal: false });
    expect(await clicks()).toEqual([{ account_id: account, target_key: linkKey(MENU), clicks: 1 }]);
  });

  it('an open shop with an unknown key does not fall through to the page alone', async () => {
    await saveLinkPage(asAdmin, input({ handle }));
    await plan({ storefront: true, link_page: true });
    await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
    expect(await resolveLinkPageClick(handle, linkKey(OTHER_LINK), true)).toBeNull();
    expect(await resolveLinkPageClick(handle, 'shop', true)).toEqual({ target: `/s/${handle}`, internal: true });
  });

  it('counts for staff need the online store or link_page', async () => {
    await saveLinkPage(asAdmin, input({ handle }));
    await resolveLinkPageClick(handle, linkKey(MENU), true);
    expect(await getLinkPageStats(asAgent, 7)).toMatchObject({ total: 1, targets: [{ key: linkKey(MENU), label: 'Menu', clicks: 1 }] });
    await plan({ storefront: true, link_page: false });
    expect(await getLinkPageStats(asAgent, 7)).toMatchObject({ total: 1 });
    await plan({ storefront: false, link_page: false });
    expect(await refusal(getLinkPageStats(asAgent, 7))).toBeInstanceOf(PlanLimitError);
  });

  it('keeps workspaces and roles apart', async () => {
    await refusal(saveLinkPage(asAgent, input({ handle })));
    expect([await site(), await row()]).toEqual([null, null]);
    await saveLinkPage(asAdmin, input({ handle }));
    await saveLinkPage(asOther, input({ handle: otherHandle }));

    const worker = getWorkerPrisma();
    await expect(withTenant({ accountId: account, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE shop_link_page SET published=false WHERE account_id=${account}::uuid`, worker)).rejects.toThrow(/permission denied/i);
    await expect(getPrisma().$queryRaw`SELECT account_id::text FROM resolve_public_link_page(${handle})`).rejects.toThrow(/permission denied/i);
    expect(await worker.$queryRaw`SELECT account_id::text FROM resolve_public_link_page(${handle})`).toEqual([{ account_id: account }]);
    expect(await worker.$queryRaw`SELECT account_id::text FROM resolve_public_link_page(${`${handle}-x`})`).toEqual([]);
    for (const client of [getPrisma(), worker]) {
      const seen = await withTenant({ accountId: other, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT account_id::text AS id FROM shop_link_page`, client);
      expect(seen).toEqual([{ id: other }]);
    }
    // Agents read the page but cannot publish it (RLS: admins write).
    expect(await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_link_page SET published=false WHERE account_id=${account}::uuid`).catch(() => 0)).toBe(0);
    expect(await row()).toEqual({ enabled: true, published: true });
  });

  it('keeps, changes and clears the own title, description and picture (backlog 307)', async () => {
    const saved = await saveLinkPage(asAdmin, input({ handle, listing: OWN }));
    expect(saved).toMatchObject(OWN);
    expect(saved.image_url).toContain('share.png');
    // Agents read them; the audit row says only which are set.
    expect(await getLinkPage(asAgent)).toMatchObject({ ...OWN, image_url: saved.image_url });
    const [audit] = await q<{ metadata: Record<string, unknown> }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.link_page_saved' ORDER BY created_at DESC LIMIT 1", [account]);
    expect(audit.metadata).toEqual({ enabled: true, links: 1, featured: 0, handle_claimed: true, own_title: true, own_description: true, own_picture: true });
    // A tab opened before the release sends none of the fields, with the switch on or off.
    const old = { enabled: true, bio: 'Old tab', links: [], featured_product_ids: [] };
    expect(await saveLinkPage(asAdmin, parseLinkPage(old))).toMatchObject({ bio: 'Old tab', ...OWN });
    switchOff();
    expect(await saveLinkPage(asAdmin, parseLinkPage(old))).toMatchObject(OWN);
    expect(await saveLinkPage(asAdmin, parseLinkPage({ ...old, seo_title: 'New' }))).toMatchObject({ ...OWN, seo_title: 'New' });
    switchOn();
    expect(await saveLinkPage(asAdmin, parseLinkPage({ ...old, seo_title: '' }))).toMatchObject({ ...OWN, seo_title: null });
    expect(await saveLinkPage(asAdmin, parseLinkPage({ ...old, image: null, seo_description: null }))).toMatchObject({ ...EMPTY, image_url: null });
    expect((await loadStandaloneLinkPage(handle))?.listing).toEqual(EMPTY);
  });

  it('refuses a picture that is not a live image of this workspace, and writes nothing (backlog 307)', async () => {
    await saveLinkPage(asAdmin, input({ handle, listing: OWN }));
    for (const id of [foreignPicture, pdf, removed, randomUUID()])
      expect(await storeRefusal(saveLinkPage(asAdmin, input({ bio: 'Changed', listing: { ...EMPTY, image: `media:${id}` } }))), id).toEqual({ code: 'invalid', field: 'image' });
    expect(await getLinkPage(asAdmin)).toMatchObject({ bio: 'Hi', ...OWN });
    // A picture removed since does not block another edit, and is not served.
    await q('UPDATE media_objects SET deleted_at=now() WHERE id=$1', [picture]);
    try {
      expect(await saveLinkPage(asAdmin, input({ listing: { ...OWN, seo_title: 'Later' } }))).toMatchObject({ seo_title: 'Later', image: OWN.image, image_url: null });
      expect(await pictureStatus()).toBe(404);
    } finally { await q('UPDATE media_objects SET deleted_at=NULL WHERE id=$1', [picture]); }
    // The table holds the limits too.
    for (const set of ["seo_title=repeat('x',71)", "seo_title=' '", "seo_description=repeat('x',161)", "image='http://x.test/a.png'"])
      await expect(q(`UPDATE shop_link_page SET ${set} WHERE account_id=$1`, [account]), set).rejects.toThrow(/shop_link_page_listing_check/);
  });

  it('keeps the fields apart between workspaces and from agents and the worker (backlog 307)', async () => {
    await saveLinkPage(asAdmin, input({ handle, listing: OWN }));
    await refusal(saveLinkPage(asAgent, input({ listing: EMPTY })));
    expect(await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_link_page SET seo_title='x' WHERE account_id=${account}::uuid`).catch(() => 0)).toBe(0);
    expect(await withTenant(asOther, (tx) => tx.$executeRaw`UPDATE shop_link_page SET seo_title='x' WHERE account_id=${account}::uuid`)).toBe(0);
    await expect(withTenant({ accountId: account, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE shop_link_page SET seo_title='x' WHERE account_id=${account}::uuid`, getWorkerPrisma())).rejects.toThrow(/permission denied/i);
    expect(await getLinkPage(asOther)).toMatchObject({ ...EMPTY, image_url: null });
    expect(await getLinkPage(asAdmin)).toMatchObject(OWN);
    // Neither workspace's page opens the other's picture, not even when a row names it.
    await saveLinkPage(asOther, input({ handle: otherHandle }));
    await q('UPDATE shop_link_page SET image=$2 WHERE account_id=$1', [other, OWN.image]);
    expect(await pictureStatus(picture, otherHandle)).toBe(404);
    expect(await pictureStatus()).toBe(200);
  });

  it('opens the picture without sign-in on a page without a shop, and nothing else (backlog 307)', async () => {
    await saveLinkPage(asAdmin, input({ handle, listing: OWN }));
    await q('UPDATE shop_storefronts SET theme=$2::jsonb WHERE account_id=$1', [account, JSON.stringify({ logo: `media:${logo}` })]);
    expect((await loadStandaloneLinkPage(handle))?.listing).toEqual(OWN);
    expect(await pictureStatus()).toBe(200);
    for (const id of [logo, pdf, foreignPicture, removed]) expect(await pictureStatus(id), id).toBe(404);
    const closed = async (why: string) => {
      expect(await loadStandaloneLinkPage(handle), why).toBeNull();
      expect(await loadPublicLinkPage(handle), why).toBeNull();
      expect(await pictureStatus(), why).toBe(404);
    };
    switchOff(); await closed('switch off'); switchOn();
    await plan({ storefront: false, link_page: false }); await closed('plan'); await plan({ storefront: false, link_page: true });
    await q("UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1", [account]); await closed('suspended');
    await q("UPDATE account_subscriptions SET status='active' WHERE account_id=$1", [account]);
    for (const mode of ['password', 'coming_soon']) {
      await q('UPDATE shop_storefronts SET access_mode=$2 WHERE account_id=$1', [account, mode]); await closed(mode);
    }
    await q("UPDATE shop_storefronts SET access_mode='open' WHERE account_id=$1", [account]);
    await q('UPDATE shop_link_page SET published=false WHERE account_id=$1', [account]); await closed('not published');
    await saveLinkPage(asAdmin, input());
    expect(await pictureStatus()).toBe(200);
    await saveLinkPage(asAdmin, input({ enabled: false })); await closed('page off');
    // Another picture chosen: the earlier one is private again.
    await saveLinkPage(asAdmin, input({ listing: { image: `media:${logo}` } }));
    expect([await pictureStatus(logo), await pictureStatus()]).toEqual([200, 404]);
  });

  it.each([['on', switchOn], ['off', switchOff]])('opens the picture on the link page of an open shop only (switch %s, backlog 307)', async (_name, set) => {
    await plan({ storefront: true, link_page: true });
    await q('INSERT INTO shop_storefronts(account_id,handle,published) VALUES($1,$2,true)', [account, handle]);
    set();
    await saveLinkPage(asAdmin, input({ listing: OWN }));
    expect((await loadPublicLinkPage(handle))?.listing).toEqual(OWN);
    expect(await pictureStatus()).toBe(200);
    for (const id of [logo, pdf, foreignPicture]) expect(await pictureStatus(id), id).toBe(404);
    const closed = async (why: string) => {
      expect(await loadPublicLinkPage(handle), why).toBeNull();
      expect(await pictureStatus(), why).toBe(404);
    };
    for (const mode of ['password', 'coming_soon']) {
      await q('UPDATE shop_storefronts SET access_mode=$2 WHERE account_id=$1', [account, mode]); await closed(mode);
    }
    await q("UPDATE shop_storefronts SET access_mode='open' WHERE account_id=$1", [account]);
    await q("UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1", [account]); await closed('suspended');
    await q("UPDATE account_subscriptions SET status='active' WHERE account_id=$1", [account]);
    // The shop is taken offline; "alone" is not wanted here.
    await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
    await q('UPDATE shop_link_page SET published=false WHERE account_id=$1', [account]); await closed('unpublished');
    await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
    expect(await pictureStatus()).toBe(200);
    await saveLinkPage(asAdmin, input({ enabled: false })); await closed('page off');
  });

  it('saves the gallery in its order, keeps it when a save does not name it, and says only how many (backlog 302)', async () => {
    galleryOn();
    const saved = await saveLinkPage(asAdmin, input({ handle, gallery: [{ id: video, alt: 'Brewing' }, { id: picture, alt: null }] }));
    expect(saved.gallery).toEqual([{ id: video, alt: 'Brewing', kind: 'video', filename: 'brew.mp4', url: expect.stringContaining('brew.mp4') },
      { id: picture, alt: null, kind: 'image', filename: 'share.png', url: expect.stringContaining('share.png') }]);
    expect((await getLinkPage(asAgent)).gallery).toEqual(saved.gallery);
    const [audit] = await q<{ metadata: Record<string, unknown> }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.link_page_saved' ORDER BY created_at DESC LIMIT 1", [account]);
    expect(audit.metadata).toMatchObject({ gallery: 2 });
    expect(JSON.stringify(audit.metadata)).not.toContain('Brewing');
    // An older tab, and any save while the switch is off.
    expect((await saveLinkPage(asAdmin, input({ bio: 'Old tab' }))).gallery).toEqual(saved.gallery);
    galleryOff();
    const old = { enabled: true, bio: null, links: [], featured_product_ids: [], gallery: [] };
    expect(await saveLinkPage(asAdmin, parseLinkPage(old))).not.toHaveProperty('gallery');
    expect(await storedGallery()).toEqual([{ id: video, alt: 'Brewing' }, { id: picture, alt: null }]);
    galleryOn();
    expect((await saveLinkPage(asAdmin, input({ gallery: items(picture, video) }))).gallery!.map((i) => i.id)).toEqual([picture, video]);
    expect((await saveLinkPage(asAdmin, input({ gallery: [] }))).gallery).toEqual([]);
  });

  it('refuses a file that is not a safe picture or MP4 of this library, and writes nothing (backlog 302)', async () => {
    galleryOn();
    await saveLinkPage(asAdmin, input({ handle, gallery: items(picture) }));
    for (const id of [foreignVideo, foreignPicture, pdf, webm, svg, removed, unlisted, randomUUID()])
      expect(await storeRefusal(saveLinkPage(asAdmin, input({ bio: 'Changed', gallery: items(picture, id) }))), id).toEqual({ code: 'invalid', field: 'gallery.1.id' });
    expect(await getLinkPage(asAdmin)).toMatchObject({ bio: 'Hi', gallery: [{ id: picture }] });
    // At most 6 videos.
    const many = Array.from({ length: 7 }, () => randomUUID());
    await q(`INSERT INTO media_objects(id,account_id,uploaded_by,bucket,object_key,content_type,byte_size,in_library)
      SELECT x, $2::uuid, $3, 'chat-media', 'account-' || $2::text || '/library/' || x::text || '.mp4', 'video/mp4', 3, true FROM unnest($1::uuid[]) x`, [many, account, owner]);
    expect(await storeRefusal(saveLinkPage(asAdmin, input({ gallery: items(...many) })))).toEqual({ code: 'invalid', field: 'gallery' });
    expect((await saveLinkPage(asAdmin, input({ gallery: items(...many.slice(1)) }))).gallery).toHaveLength(6);
    // The table holds the limits too.
    for (const bad of ['{}', '"x"', JSON.stringify(items(...Array.from({ length: 25 }, () => picture))), JSON.stringify([{ id: picture, alt: 'x'.repeat(17000) }])])
      await expect(q('UPDATE shop_link_page SET gallery=$2::jsonb WHERE account_id=$1', [account, bad]), bad.slice(0, 20)).rejects.toThrow(/shop_link_page_gallery_check/);
  });

  it('waits for a delete of a picked file that is under way, then refuses the file and writes nothing (backlog 302)', async () => {
    galleryOn();
    await saveLinkPage(asAdmin, input({ handle, gallery: items(picture) }));
    const going = randomUUID();
    await q(`INSERT INTO media_objects(id,account_id,uploaded_by,bucket,object_key,content_type,byte_size,in_library)
      VALUES($1,$2::uuid,$3,'chat-media','account-' || $2::text || '/library/going.png','image/png',3,true)`, [going, account, owner]);
    let saving: Promise<unknown> | undefined;
    // The library's own delete, held open until the save waits for it.
    await withTenant(asAdmin, async (tx) => {
      expect(await prepareLibraryDelete(tx, account, going, asAdmin)).toMatchObject({ outcome: 'remove' });
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      saving = storeRefusal(saveLinkPage(asAdmin, input({ bio: 'Changed', gallery: items(picture, going) })));
      saving.catch(() => undefined);
      await expect.poll(async () => (await q('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid])).length, { timeout: 4_000 }).toBe(1);
    });
    expect(await saving).toEqual({ code: 'invalid', field: 'gallery.1.id' });
    expect(await getLinkPage(asAdmin)).toMatchObject({ bio: 'Hi', gallery: [{ id: picture }] });
    expect(await storedGallery()).toEqual(items(picture));
  });

  it('keeps showing a gallery file that was taken out of the library, and drops one that is gone (backlog 302)', async () => {
    galleryOn();
    await saveLinkPage(asAdmin, input({ handle, gallery: items(picture, video) }));
    try {
      await q('UPDATE media_objects SET in_library=false WHERE id=$1', [video]);
      expect((await saveLinkPage(asAdmin, input({ bio: 'Later', gallery: items(video, picture) }))).gallery!.map((i) => i.id)).toEqual([video, picture]);
      expect(await videoStatus()).toBe(206);
      await q('UPDATE media_objects SET deleted_at=now() WHERE id=$1', [video]);
      expect((await loadStandaloneLinkPage(handle))?.gallery?.map((i) => i.id)).toEqual([picture]);
      expect(await videoStatus()).toBe(404);
      // It does not block another edit.
      expect((await saveLinkPage(asAdmin, input({ gallery: items(video, picture) }))).gallery!.map((i) => i.id)).toEqual([picture]);
    } finally { await q('UPDATE media_objects SET in_library=true, deleted_at=NULL WHERE id=$1', [video]); }
  });

  it('keeps the gallery apart between workspaces and from agents and the worker (backlog 302)', async () => {
    galleryOn();
    await saveLinkPage(asAdmin, input({ handle, gallery: items(picture, video) }));
    await refusal(saveLinkPage(asAgent, input({ gallery: [] })));
    expect(await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_link_page SET gallery='[]' WHERE account_id=${account}::uuid`).catch(() => 0)).toBe(0);
    expect(await withTenant(asOther, (tx) => tx.$executeRaw`UPDATE shop_link_page SET gallery='[]' WHERE account_id=${account}::uuid`)).toBe(0);
    await expect(withTenant({ accountId: account, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE shop_link_page SET gallery='[]' WHERE account_id=${account}::uuid`, getWorkerPrisma())).rejects.toThrow(/permission denied/i);
    expect(await storedGallery()).toEqual(items(picture, video));
    // Not even a row of another workspace that names the files opens them.
    await saveLinkPage(asOther, input({ handle: otherHandle }));
    await q('UPDATE shop_link_page SET gallery=$2::jsonb WHERE account_id=$1', [other, JSON.stringify(items(picture, video))]);
    expect((await loadStandaloneLinkPage(otherHandle))?.gallery).toEqual([]);
    expect([await pictureStatus(picture, otherHandle), await videoStatus(video, otherHandle)]).toEqual([404, 404]);
    expect([await pictureStatus(), await videoStatus()]).toEqual([200, 206]);
  });

  it.each([['of an open shop', true], ['without a shop', false]])('opens gallery files only while a page %s shows them (backlog 302)', async (_name, withShop) => {
    galleryOn();
    if (withShop) {
      await plan({ storefront: true, link_page: true });
      await q('INSERT INTO shop_storefronts(account_id,handle,published) VALUES($1,$2,true)', [account, handle]);
    }
    const page = () => (withShop ? loadPublicLinkPage(handle) : loadStandaloneLinkPage(handle));
    await saveLinkPage(asAdmin, input({ handle, gallery: [{ id: video, alt: 'Brewing' }, { id: picture, alt: null }] }));
    const url = (id: string) => `/api/public/store/${handle}/media/${id}`;
    expect((await page())?.gallery).toEqual([{ id: video, kind: 'video', alt: 'Brewing', url: url(video) }, { id: picture, kind: 'image', alt: null, url: url(picture) }]);
    const open = async () => [await pictureStatus(), await videoStatus()];
    expect(await open()).toEqual([200, 206]);
    for (const id of [logo, pdf, webm, svg, unlisted, foreignPicture, foreignVideo]) expect([await pictureStatus(id), await videoStatus(id)], id).toEqual([404, 404]);

    galleryOff();
    expect(await page()).not.toHaveProperty('gallery');
    expect(await open(), 'switch off').toEqual([404, 404]);
    galleryOn();
    for (const [why, close, reopen] of [
      ['password', "UPDATE shop_storefronts SET access_mode='password' WHERE account_id=$1", "UPDATE shop_storefronts SET access_mode='open' WHERE account_id=$1"],
      ['coming soon', "UPDATE shop_storefronts SET access_mode='coming_soon' WHERE account_id=$1", "UPDATE shop_storefronts SET access_mode='open' WHERE account_id=$1"],
      ['unpaid', "UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1", "UPDATE account_subscriptions SET status='active' WHERE account_id=$1"],
      ['closing', "INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now()+interval '30 days')", 'DELETE FROM account_lifecycle WHERE account_id=$1'],
      ['suspended', "INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason) VALUES($1,'admin_suspended',now(),'test')", 'DELETE FROM account_lifecycle WHERE account_id=$1'],
    ]) {
      await q(close, [account]);
      expect(await page(), why).toBeNull();
      expect(await open(), why).toEqual([404, 404]);
      await q(reopen, [account]);
      expect(await open(), why).toEqual([200, 206]);
    }
    // Taken out of the gallery: private again.
    await saveLinkPage(asAdmin, input({ gallery: items(picture) }));
    expect(await open()).toEqual([200, 404]);
    await saveLinkPage(asAdmin, input({ enabled: false }));
    expect(await open()).toEqual([404, 404]);
  });

  it('shows the button look and the video behind the page only while the switch is on (backlog 297)', async () => {
    const on = () => vi.stubEnv('PAGE_DESIGN_ENABLED', 'true'), off = () => vi.stubEnv('PAGE_DESIGN_ENABLED', '');
    off();
    expect(await saveLinkPage(asAdmin, input({ handle }))).not.toHaveProperty('design');
    on();
    expect((await getLinkPage(asAgent)).design).toEqual({ buttons: null, video: null, phones: false });
    expect(await loadStandaloneLinkPage(handle)).not.toHaveProperty('design');
    expect((await saveLinkPage(asAdmin, input({ design: { buttons: 'soft', video, phones: false } }))).design).toEqual({ buttons: 'soft', video: { id: video, filename: 'brew.mp4', bytes: 3 }, phones: false });
    expect((await loadStandaloneLinkPage(handle))?.design).toEqual({ buttons: 'soft', video: `/api/public/store/${handle}/media/${video}`, phones: false });
    // Phones only once the owner allows it, and no longer without the video.
    expect((await saveLinkPage(asAdmin, input({ design: { buttons: 'soft', video, phones: true } }))).design?.phones).toBe(true);
    expect((await loadStandaloneLinkPage(handle))?.design?.phones).toBe(true);
    expect(await videoStatus()).toBe(206);
    // A save that does not name it keeps it.
    expect((await saveLinkPage(asAdmin, input({ bio: 'Later' }))).design).toMatchObject({ buttons: 'soft', phones: true });

    off();
    expect(await loadStandaloneLinkPage(handle)).not.toHaveProperty('design');
    expect(await videoStatus()).toBe(404);
    on();
    await saveLinkPage(asAdmin, input({ enabled: false }));
    expect(await videoStatus(), 'page off').toBe(404);
    await saveLinkPage(asAdmin, input());
    // Out of the library it still plays and does not block another change; gone, it is left out.
    try {
      await q('UPDATE media_objects SET in_library=false WHERE id=$1', [video]);
      expect((await saveLinkPage(asAdmin, input({ design: { buttons: null, video, phones: false } }))).design).toMatchObject({ buttons: null, video: { id: video } });
      await q('UPDATE media_objects SET deleted_at=now() WHERE id=$1', [video]);
      expect(await loadStandaloneLinkPage(handle)).not.toHaveProperty('design');
      expect(await videoStatus()).toBe(404);
    } finally { await q('UPDATE media_objects SET in_library=true, deleted_at=NULL WHERE id=$1', [video]); }
  });

  it('takes only an MP4 of this workspace\'s library, from an admin (backlog 297)', async () => {
    vi.stubEnv('PAGE_DESIGN_ENABLED', 'true');
    await saveLinkPage(asAdmin, input({ handle }));
    for (const id of [picture, pdf, webm, svg, unlisted, foreignVideo, removed, randomUUID()])
      expect(await storeRefusal(saveLinkPage(asAdmin, input({ bio: 'No', design: { buttons: 'hard', video: id, phones: true } }))), id).toEqual({ code: 'invalid', field: 'design.video' });
    expect(await getLinkPage(asAdmin)).toMatchObject({ bio: 'Hi', design: { buttons: null, video: null, phones: false } });
    await refusal(saveLinkPage(asAgent, input({ design: { buttons: 'hard', video: null, phones: false } })));
    expect(await withTenant(asOther, (tx) => tx.$executeRaw`UPDATE shop_link_page SET button_look='hard' WHERE account_id=${account}::uuid`)).toBe(0);
    // Not even a row of another workspace that names the file opens it.
    await saveLinkPage(asOther, input({ handle: otherHandle }));
    await q('UPDATE shop_link_page SET background_video=$2 WHERE account_id=$1', [other, `media:${video}`]);
    expect(await loadStandaloneLinkPage(otherHandle)).not.toHaveProperty('design');
    expect(await videoStatus(video, otherHandle)).toBe(404);
    for (const [column, value] of [['button_look', 'red'], ['background_video', 'https://a.example/a.mp4'], ['background_video', `media:${video}"`]])
      await expect(q(`UPDATE shop_link_page SET ${column}=$2 WHERE account_id=$1`, [account, value])).rejects.toThrow(/shop_link_page_(button_look|background_video)_check/);
  });

  it('takes a font into use again that was marked as deleted, and no one else\'s (backlog 297)', async () => {
    const { S3Client } = await import('@aws-sdk/client-s3');
    const { saveShopFont } = await import('./shop-font');
    const { readFileSync } = await import('node:fs');
    for (const [name, value] of Object.entries({ S3_ENDPOINT: 'https://storage.invalid', S3_BUCKET: 'test', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test', S3_REGION: 'auto' })) vi.stubEnv(name, value);
    const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation((async () => ({})) as never);
    const bytes = new Uint8Array(readFileSync('src/app/fonts/shop/inter/inter-latin-400-normal.woff2'));
    try {
      await plan({ storefront: true, link_page: true });
      await plan({ storefront: true, link_page: true }, other);
      const { id } = await saveShopFont(asAdmin, bytes), { id: foreign } = await saveShopFont(asOther, bytes);
      await q('UPDATE media_objects SET deleted_at=now() WHERE id=ANY($1::uuid[])', [[id, foreign]]);
      expect((await saveShopFont(asAdmin, bytes)).id).toBe(id);
      expect(await q('SELECT id, deleted_at IS NULL AS used FROM media_objects WHERE id=ANY($1::uuid[])', [[id, foreign]]))
        .toEqual(expect.arrayContaining([{ id, used: true }, { id: foreign, used: false }]));
      expect(send).toHaveBeenCalledTimes(3);
      await q('UPDATE media_objects SET deleted_at=now() WHERE id=$1', [id]);
      send.mockRejectedValue(new Error('storage is down'));
      await expect(saveShopFont(asAdmin, bytes)).rejects.toThrow();
      expect((await q<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM media_objects WHERE id=$1', [id]))[0].deleted, 'not without its file').toBe(true);
    } finally { send.mockRestore(); }
  });

  it('opens the shop\'s own font only on the pages of its own workspace that draw with it (backlog 297)', async () => {
    vi.stubEnv('PAGE_DESIGN_ENABLED', 'true');
    const font = randomUUID(), foreign = randomUUID();
    for (const [id, workspace] of [[font, account], [foreign, other]])
      await q(`INSERT INTO media_objects(id,account_id,uploaded_by,bucket,object_key,content_type,byte_size) VALUES($1,$2::uuid,$3,'chat-media','account-' || $2::text || '/shop-fonts/' || repeat('a',64) || '.woff2','font/woff2',3)`, [id, workspace, owner]);
    const theme = (id: string, use = ['body']) => JSON.stringify({ ownFont: { file: `media:${id}`, name: 'Brand', use } });
    const uses = (id: string, use?: string[]) => q('UPDATE shop_storefronts SET theme=$2::jsonb WHERE account_id=$1', [account, theme(id, use)]);
    try {
      await saveLinkPage(asAdmin, input({ handle }));
      expect(await pictureStatus(font)).toBe(404);
      await uses(font);
      expect(await pictureStatus(font)).toBe(200);
      expect((await loadStandaloneLinkPage(handle))?.shop.theme.ownFont?.use).toEqual(['body']);
      await uses(foreign);
      expect(await pictureStatus(foreign), 'another workspace').toBe(404);
      await uses(font, []);
      expect(await pictureStatus(font), 'not drawn').toBe(404);
      await uses(font);
      vi.stubEnv('PAGE_DESIGN_ENABLED', '');
      expect(await pictureStatus(font), 'switch off').toBe(404);
      expect((await loadStandaloneLinkPage(handle))?.shop.theme).not.toHaveProperty('ownFont');
      vi.stubEnv('PAGE_DESIGN_ENABLED', 'true');
      // An open shop, then a locked one.
      await plan({ storefront: true, link_page: true });
      await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
      expect(await pictureStatus(font), 'open shop').toBe(200);
      // The generic routes can neither change nor remove it.
      for (const mode of ['write', 'delete'] as const)
        await expect(withTenant(asAdmin, (tx) => assertDirectObjectChange(tx, account, 'chat-media', `account-${account}/shop-fonts/${'a'.repeat(64)}.woff2`, asAdmin, mode))).rejects.toMatchObject({ code: 'forbidden' });
      await q("UPDATE shop_storefronts SET access_mode='password' WHERE account_id=$1", [account]);
      expect(await pictureStatus(font), 'locked shop').toBe(404);
    } finally { await q('DELETE FROM media_objects WHERE id=ANY($1::uuid[])', [[font, foreign]]); }
  });

  it('does not open the picture of a closed page through a preview link of the shop (backlog 307)', async () => {
    await plan({ storefront: true, link_page: true });
    await q('INSERT INTO shop_storefronts(account_id,handle,published) VALUES($1,$2,false)', [account, handle]);
    await saveLinkPage(asAdmin, input({ listing: OWN }));
    await q('UPDATE shop_link_page SET published=false WHERE account_id=$1', [account]);
    const { links: [link] } = await runDraftAction(asAdmin, parseDraftAction({ action: 'link', days: 1, label: 'Photographer' }));
    const token = previewToken(account, link.id);
    expect(await openPreview(handle, token)).not.toBeNull();
    jar.cookies = { [previewCookieName(handle)]: token };
    expect(await loadPublicLinkPage(handle)).toBeNull();
    expect(await loadStandaloneLinkPage(handle)).toBeNull();
    expect(await pictureStatus()).toBe(404);
  });

  it('is on for every plan and every earlier plan version (owner decision)', async () => {
    expect(await q("SELECT id FROM plans WHERE (features->>'link_page')::boolean IS NOT TRUE")).toEqual([]);
    expect(await q("SELECT plan_id, version FROM plan_versions WHERE (features->>'link_page')::boolean IS NOT TRUE")).toEqual([]);
    await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [account]);
    expect((await withTenant({ accountId: account, role: 'owner' }, (tx) => getEntitlements(tx, account), getWorkerPrisma())).features.link_page).toBe(true);
  });
});
