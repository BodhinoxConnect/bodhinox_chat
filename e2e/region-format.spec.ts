import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// v1.1-q region formats and German (REGION_FORMAT_ENABLED and APP_EXTRA_LOCALES come from scripts/e2e-server.cjs). The
// region test has its own workspace; the German one stubs the locale answer, so the shared test user's choices never change.

/** A heading that is a message path ("Inbox.title") instead of text. */
const KEY_PATH = /^[A-Z][A-Za-z]+\.[a-zA-Z]/;

async function stubLocale(page: Page, own: Record<string, unknown>) {
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: {
      language: null, workspace_language: null, effective: 'en', changed: false, available: ['en', 'es', 'ko', 'pt', 'hi', 'de', 'fr', 'zh'],
      region_format: null, workspace_region_format: null, effective_region: null, region_changed: false, regions: [], ...own,
    },
  }));
}

/** Hydration faults of every page opened from here on. */
function hydrationErrors(page: Page): string[] {
  const found: string[] = [];
  const note = (text: string) => { if (/hydrat|did not match|Minified React error #(418|423|425)/i.test(text)) found.push(text); };
  page.on('console', (message) => { if (message.type() === 'error') note(message.text()); });
  page.on('pageerror', (error) => note(error.message));
  return found;
}

const regionCookie = async (page: Page) => (await page.context().cookies()).find((cookie) => cookie.name === 'bodhinox_region')?.value;

test.describe('a workspace region', () => {
  // Its own workspace, so the real locale answer is used: one order of 1,234.50 rupees and a public shop selling at that price.
  let shop: Workspace;
  const handle = `e2e-region-${randomBytes(4).toString('hex')}`;
  const setRegion = (tag: string | null) => withDb((db) => db.query('UPDATE accounts SET region_format=$2 WHERE id=$1', [shop.accountId, tag]));

  test.beforeAll(async () => {
    shop = await seedWorkspace('region');
    const [product, variant, category] = [randomUUID(), randomUUID(), randomUUID()];
    await withDb(async (db) => {
      const id = shop.accountId;
      await db.query(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,legal_name,state_code,
        document_prefix,storefront_title) VALUES($1,'INR',true,1800,true,'E2E Region Store','29','RCPT','E2E Region')`, [id]);
      await db.query("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [id, handle]);
      await db.query("INSERT INTO shop_categories(id,account_id,name,position,slug) VALUES($1,$2,'Oils',1,'oils')", [category, id]);
      await db.query(`INSERT INTO shop_products(id,account_id,name,description,status,content_reviewed_by,content_reviewed_at,category_id,slug)
        VALUES($1,$2,'Region Oil','Small batch.','published',$3,NOW(),$4,'region-oil')`, [product, id, shop.owner.id, category]);
      await db.query(`INSERT INTO shop_variants(id,account_id,product_id,sku,option_values,price_minor,position)
        VALUES($1,$2,$3,$4,'{"Size":"100ml"}',123450,0)`, [variant, id, product, `REGION-${handle}`]);
      await db.query('INSERT INTO inventory_levels(account_id,variant_id,on_hand,reserved) VALUES($1,$2,9,0)', [id, variant]);
      await db.query(`INSERT INTO orders(id,account_id,source,currency,subtotal_minor,discount_minor,shipping_minor,tax_minor,tax_inclusive,
          total_minor,status,priced_at,paid_at,amount_paid_minor,checkout_attempt)
        VALUES($1,$2,'storefront','INR',123450,0,0,0,true,123450,'paid',NOW(),NOW(),123450,1)`, [randomUUID(), id]);
    });
  });
  test.afterAll(async () => { if (shop) await removeWorkspaces([shop.accountId], [shop.owner.id]); });

  test('changes amounts and dates on the first visit, and goes back when it is cleared', async ({ page }) => {
    test.setTimeout(300_000);
    const hydration = hydrationErrors(page);
    const total = page.locator('main').getByText(/1[.,]234[.,]50/).filter({ visible: true }).first();
    const joined = page.locator('main').getByText(/^(\w+ \d{1,2}, \d{4}|\d{1,2}\. \p{L}+ \d{4})$/u).first();
    await login(page, shop.owner);
    await page.goto('/commerce/orders');
    await expect(total).toHaveText('₹1,234.50');
    await page.goto('/settings?tab=profile');
    await expect(joined).toHaveText(/^\w+ \d{1,2}, \d{4}$/);
    expect(await regionCookie(page)).toBeUndefined();
    // The page's own locale check has to be over: answered after the change below, it reloads and cancels the next goto.
    await settled(page);

    // Changed elsewhere (an admin, another browser): the next load still has the old cookie and corrects itself.
    await setRegion('de-DE');
    await page.goto('/commerce/orders');
    await expect(total).toHaveText(/^1\.234,50\s₹$/);
    expect(await regionCookie(page)).toBe('de-DE');
    await page.goto('/settings?tab=profile');
    await expect(joined).toHaveText(/^\d{1,2}\. \p{L}+ \d{4}$/u);
    await page.goto('/settings?tab=workspace');
    await expect(page.locator('#workspace-region')).toContainText('Germany');
    await expect(page.getByText('1.234.567,89').first()).toBeVisible();
    for (const path of ['/inbox', '/dashboard']) {
      await page.goto(path);
      await settled(page);
    }

    // The cookie is still there, but the workspace has no region any more (also what the switch turned off answers).
    await setRegion(null);
    await page.goto('/commerce/orders');
    await expect(total).toHaveText('₹1,234.50');
    expect(await regionCookie(page)).toBeUndefined();
    expect(hydration).toEqual([]);
  });

  test('never reaches the public shop, whose prices stay as the server wrote them', async ({ page }) => {
    test.setTimeout(240_000);
    await page.goto('/login');
    await page.context().addCookies([{ name: 'bodhinox_region', value: 'de-DE', url: page.url(), sameSite: 'Lax' }]);
    const hydration = hydrationErrors(page);
    expect((await page.goto(`/s/${handle}/p/region-oil`))?.status()).toBe(200);
    await settled(page);
    await expect(page.getByText('₹1,234.50').first()).toBeVisible();
    await expect(page.getByText('1.234,50')).toHaveCount(0);
    expect(hydration).toEqual([]);
  });
});

test('the daily screens are in German and the rest falls back to English', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.owner);
  await settled(page);
  await stubLocale(page, { language: 'de', effective: 'de' });
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'de', url: page.url(), httpOnly: true, sameSite: 'Lax' }]);

  await page.goto('/inbox');
  await settled(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.getByRole('link', { name: /Posteingang/ }).first()).toBeVisible();

  await page.goto('/commerce/orders');
  await settled(page);
  await expect(page.getByRole('heading', { name: 'Orders' }).first()).toBeVisible();
  for (const heading of await page.getByRole('heading').allInnerTexts()) expect(heading).not.toMatch(KEY_PATH);
});
