import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// v1.4-f: a shop on its own address, http://shop-e2e-<run>.localhost:<port> (browsers open every *.localhost name on this machine).
// The address is written as the database owner: no DNS and no hosting console here. Lookups are kept 60 seconds, so the host and
// the handle are new in every run.
const run = randomBytes(4).toString('hex');
const handle = `dom-${run}`;
const host = `shop-e2e-${run}.localhost`;
const port = process.env.E2E_PORT || '3100';
const SHOP = `http://${host}:${port}`;
const APP = `http://localhost:${port}`;
const buyerToken = randomBytes(32).toString('base64url');
const product = { id: randomUUID(), slug: 'tulsi-tea', name: `Tulsi Tea ${run}` };
let workspace: Workspace;

test.beforeAll(async () => {
  workspace = await seedWorkspace('shop-domain');
  const { accountId, owner } = workspace;
  const variant = randomUUID(), contact = randomUUID(), category = randomUUID();
  await withDb(async (db) => {
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,legal_name,state_code,document_prefix,storefront_title)
      VALUES($1,'INR',true,1800,true,'E2E Domain Store','29','RCPT',$2)`, [accountId, `E2E Domain ${run}`]);
    await q("INSERT INTO shipping_rates(account_id,name,country,fee_minor) VALUES($1,'India','IN',5000)", [accountId]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [accountId, handle]);
    await q("INSERT INTO shop_categories(id,account_id,name,position,slug) VALUES($1,$2,'Teas',1,'teas')", [category, accountId]);
    await q(`INSERT INTO shop_products(id,account_id,name,description,status,content_reviewed_by,content_reviewed_at,category_id,slug)
      VALUES($1,$2,$3,'Small batch.','published',$4,NOW(),$5,$6)`, [product.id, accountId, product.name, owner.id, category, product.slug]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor,position) VALUES($1,$2,$3,$4,20000,0)", [variant, accountId, product.id, `DOM-${run}`]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand,reserved) VALUES($1,$2,10,0)', [accountId, variant]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'E2E Domain Buyer',$4)", [contact, accountId, owner.id, `1419${String(Date.now()).slice(-7)}`]);
    await q("INSERT INTO shop_customer_sessions(account_id,contact_id,token_hash,expires_at) VALUES($1,$2,$3,now() + interval '1 day')",
      [accountId, contact, createHash('sha256').update(buyerToken).digest('hex')]);
    await q(`INSERT INTO shop_domains(account_id,hostname,status,verified_at,activated_at,cname_target) VALUES($1,$2,'active',now(),now(),'e2e.up.railway.app')`, [accountId, host]);
  });
});

// next dev compiles a page on its first request, which can take longer than a click should wait. Node does not know *.localhost
// names, so the address goes in the Host header.
test.beforeAll(async ({ request }) => {
  test.setTimeout(240_000);
  for (const path of ['/', `/p/${product.slug}`, '/c/teas', '/cart', '/account'])
    expect((await request.get(`${APP}${path}`, { headers: { host: `${host}:${port}` }, timeout: 120_000 })).status(), path).toBe(200);
});

test.afterAll(async () => {
  if (workspace) await removeWorkspaces([workspace.accountId], [workspace.owner.id]);
});

/** Every in-shop link on the page in the long form (there must be none). */
const longLinks = (page: Page) => page.locator(`a[href*="/s/${handle}"]`).count();

test('a buyer walks the shop on its own address, with short links and no hydration error', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error' && /hydrat|did not match/i.test(message.text())) problems.push(message.text().slice(0, 400)); });
  page.on('pageerror', (error) => problems.push(error.message));

  expect((await page.goto(`${SHOP}/`))?.status()).toBe(200);
  await expect(page.locator('header')).toContainText(`E2E Domain ${run}`);
  expect(await longLinks(page)).toBe(0);

  // A link inside the shop, and Back.
  await page.getByRole('link', { name: product.name }).first().click();
  await expect(page).toHaveURL(`${SHOP}/p/${product.slug}`);
  await expect(page.getByRole('heading', { level: 1, name: product.name })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`${SHOP}/`);
  await page.goForward();
  await expect(page.getByRole('heading', { level: 1, name: product.name })).toBeVisible();
  // A fresh load, as a search engine sees it.
  await page.goto(`${SHOP}/p/${product.slug}`);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${SHOP}/p/${product.slug}`);

  await page.getByRole('button', { name: 'Add to cart' }).first().click();
  await expect(page.getByText('Added').first()).toBeVisible();
  await page.goto(`${SHOP}/cart`);
  await expect(page.getByRole('link', { name: product.name })).toBeVisible();
  expect(await longLinks(page)).toBe(0);

  // A request that changes nothing but goes through the origin check of the shop's own address.
  await page.getByLabel('Pincode for shipping').fill('560001');
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.locator('aside dl')).toContainText('₹50.00');
  expect(problems).toEqual([]);
});

test('long addresses shorten, and the app address sends page views on', async ({ page }) => {
  await page.goto(`${SHOP}/s/${handle}/p/${product.slug}?ref=x`);
  await expect(page).toHaveURL(`${SHOP}/p/${product.slug}?ref=x`);
  await page.goto(`${APP}/s/${handle}/c/teas`);
  await expect(page).toHaveURL(`${SHOP}/c/teas`);
  await expect(page.getByRole('heading', { level: 1, name: 'Teas' })).toBeVisible();
});

test('the buyer account works with a cookie for the whole address, and signs out', async ({ page, context }) => {
  await context.addCookies([{ name: 'shop_customer', value: buyerToken, domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }]);
  await page.goto(`${SHOP}/account`);
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();
  expect((await context.cookies(SHOP)).filter((c) => c.name === 'shop_customer')).toEqual([]);
});

test('nothing of the app exists on the shop address, and an unknown address is not found', async ({ page }) => {
  for (const path of ['/dashboard', '/login', '/platform', '/api/auth/session', '/s/another-shop']) expect((await page.goto(`${SHOP}${path}`))?.status(), path).toBe(404);
  expect((await page.goto(`http://nobody-${run}.localhost:${port}/`))?.status()).toBe(404);
  const robots = await page.goto(`${SHOP}/robots.txt`);
  expect(await robots?.text()).toContain(`Sitemap: ${SHOP}/sitemap.xml`);
  expect((await page.goto(`${APP}/login`))?.status()).toBe(200);
});
