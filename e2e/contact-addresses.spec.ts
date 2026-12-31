import { expect, test, type Locator, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { login, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// A07 (175): the saved addresses of a customer on the contact page, and "Deliver to" on a new order. The switch is set in scripts/e2e-server.cjs.
const t = en.Contacts.addresses;
const o = en.Sales.orders.new;
let shop: Workspace;
let home: Workspace;
let agent: SeededUser;
let asha = '';

/** Pictures only where E2E_SHOTS names a folder, outside the project: the dev server watches the project. */
const shot = async (page: Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/addresses-${name}.png`, animations: 'disabled' });
};
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
/** Goes to a control with the Tab key alone, as a keyboard user does. */
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('The control cannot be reached with the Tab key');
}
const section = (page: Page) => page.locator('section[data-support-area="contacts.profile.addresses"]');
const rows = (page: Page) => section(page).locator('[data-address-row]');
const stored = () => withDb(async (db) => (await db.query<Record<string, string | null>>(
  'SELECT name, phone, line1, city, state_code, postal_code, country FROM shop_customer_addresses WHERE contact_id=$1 ORDER BY created_at', [asha])).rows);
const save = (contact: string, line1: string, city: string, instructions: string | null = null) => withDb((db) => db.query(
  `INSERT INTO shop_customer_addresses(account_id,contact_id,name,phone,line1,city,state,state_code,postal_code,country,instructions,created_at)
   VALUES($1,$2,'Asha Rao','+919812345678',$3,$4,'Karnataka','29','560001','IN',$5,clock_timestamp())`, [shop.accountId, contact, line1, city, instructions]));

async function open(page: Page, user: SeededUser, path: string) {
  // next dev's own badge sits on top of the page at phone width. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  await login(page, user);
  await page.goto(path);
}
/** The New order window with this customer picked. */
async function newOrder(page: Page, name: string): Promise<Locator> {
  await page.getByRole('main').getByRole('button', { name: en.Sales.orders.newOrder, exact: true }).first().click({ timeout: 90_000 });
  const window = page.getByRole('dialog', { name: o.title });
  await window.locator('#new-order-customer').fill(name);
  await page.getByRole('option', { name: new RegExp(name) }).first().click();
  return window;
}

test.describe('saved addresses of a customer', () => {
  test.use({ actionTimeout: 60_000 });
  test.beforeEach(async () => {
    test.slow();
    shop = await seedWorkspace('addresses');
    home = await seedWorkspace('addresses-agent');
    agent = home.owner;
    await withDb(async (db) => {
      await db.query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',now()-interval '1 day')", [shop.accountId, agent.id]);
      const contact = async (name: string, phone: string) => (await db.query<{ id: string }>(
        'INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [shop.accountId, shop.owner.id, name, phone])).rows[0].id;
      asha = await contact('Asha Rao', '+919812345678');
      await contact('Ravi Kumar', '+919812340000');
      await db.query("INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps) VALUES($1,'INR',true,1800)", [shop.accountId]);
      const product = (await db.query<{ id: string }>("INSERT INTO shop_products(account_id,name,status,content_reviewed_at) VALUES($1,'Face oil','published',now()) RETURNING id", [shop.accountId])).rows[0].id;
      const variant = (await db.query<{ id: string }>("INSERT INTO shop_variants(account_id,product_id,sku,price_minor) VALUES($1,$2,'OIL-15',129900) RETURNING id", [shop.accountId, product])).rows[0].id;
      await db.query('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,50)', [shop.accountId, variant]);
    });
  });
  test.afterEach(() => removeWorkspaces([shop.accountId, home.accountId], [shop.owner.id, agent.id]));

  test('an agent adds with the keyboard only, corrects a refused field, changes and deletes; the sixth is not offered', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await open(page, agent, `/contacts/${asha}`);
    await expect(section(page)).toContainText(t.none, { timeout: 90_000 });
    const add = section(page).getByRole('button', { name: t.add, exact: true });
    await add.focus();
    await page.keyboard.press('Enter');
    const window = page.getByRole('dialog', { name: t.add });
    const field = (key: keyof typeof t.fields) => window.getByLabel(t.fields[key], { exact: true });
    await expect(field('name')).toHaveValue('Asha Rao');
    await expect(field('phone')).toHaveValue('+919812345678');
    await expect(field('country')).toHaveValue('IN');
    await tabTo(page, field('line1'));
    await page.keyboard.type('12 MG Road');
    await tabTo(page, field('city'));
    await page.keyboard.type('   ');
    await tabTo(page, field('postal_code'));
    await page.keyboard.type('!!');
    await page.keyboard.press('Enter');
    // Only spaces in a required field: said there, nothing is sent.
    await expect(field('city')).toBeFocused();
    await expect(field('city')).toHaveAccessibleDescription(t.checkField);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Bengaluru');
    await page.keyboard.press('Enter');
    await expect(window.getByRole('alert')).toHaveText(t.checkField);
    await expect(field('postal_code')).toBeFocused();
    await expect(field('postal_code')).toHaveAccessibleDescription(t.checkField);
    await shot(page, 'form-refused');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('560001');
    await page.keyboard.press('Enter');
    await expect(window).toBeHidden();
    await expect(rows(page)).toContainText('12 MG Road, Bengaluru, 560001, India');
    expect(await stored()).toEqual([{ name: 'Asha Rao', phone: '+919812345678', line1: '12 MG Road', city: 'Bengaluru', state_code: null, postal_code: '560001', country: 'IN' }]);

    // The buyer saves one in the shop meanwhile; its state code, which has no field, outlives an edit here.
    await save(asha, '4 Lake View', 'Mysuru', 'Leave it with the guard');
    await page.reload();
    await expect(rows(page)).toHaveCount(2, { timeout: 90_000 });
    await expect(rows(page).nth(1)).toContainText('Leave it with the guard');
    await section(page).scrollIntoViewIfNeeded();
    await shot(page, 'contact');
    await rows(page).nth(1).getByRole('button', { name: t.editOne.replace('{address}', '4 Lake View, Mysuru, Karnataka, 560001, India') }).click();
    const edit = page.getByRole('dialog', { name: t.edit });
    await edit.getByLabel(t.fields.city, { exact: true }).fill('Mandya');
    await edit.getByRole('button', { name: t.save }).click();
    await expect(rows(page).nth(1)).toContainText('Mandya');
    expect((await stored())[1]).toMatchObject({ city: 'Mandya', state_code: '29' });

    await rows(page).first().getByRole('button', { name: /^Delete address/ }).click();
    const ask = page.getByRole('dialog', { name: t.deleteTitle });
    // Starts on Cancel: a stray Enter deletes nothing.
    await expect(ask.getByRole('button', { name: en.Contacts.redesign.cancel })).toBeFocused();
    await shot(page, 'delete');
    await ask.getByRole('button', { name: t.delete, exact: true }).click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('Mandya');

    for (let i = 0; i < 4; i++) await save(asha, `${i} Park Street`, 'Pune');
    // The page still shows one and offers a sixth: the server refuses it, and the list is read again.
    await add.click();
    await field('line1').fill('One too many');
    await field('city').fill('Pune');
    await field('postal_code').fill('411001');
    await window.getByRole('button', { name: t.save }).click();
    await expect(page.getByText(t.limit.replace('{max}', '5')).first()).toBeVisible();
    await expect(rows(page)).toHaveCount(5);
    await expect(add).toHaveCount(0);
    expect(await stored()).toHaveLength(5);
  });

  test('"Deliver to" on a new order: only the id is sent, the total stays, and the order shows the address', async ({ page }) => {
    await save(asha, '12 MG Road', 'Bengaluru');
    await save(asha, '4 Lake View', 'Mysuru');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await open(page, agent, '/commerce/orders');
    const window = await newOrder(page, 'Ravi');
    await expect(window.getByText(t.customerHasNone)).toBeVisible();
    await expect(window.getByRole('combobox', { name: t.deliverTo })).toBeDisabled();
    await shot(page, 'order-none');
    await window.getByRole('button', { name: en.ContactPicker.change }).click();
    await window.getByTestId('contact-field').getByRole('combobox').or(window.locator('#new-order-customer')).first().fill('Asha');
    await page.getByRole('option', { name: /Asha/ }).first().click();
    await window.getByText('Face oil').first().click();
    await expect(window.locator('strong').last()).toHaveText('₹1,299.00');
    const pick = window.getByRole('combobox', { name: t.deliverTo });
    await expect(pick).toContainText(t.noAddress);
    await expect(pick).toHaveAccessibleDescription(t.deliverToHint);
    // Same words while the addresses load; a field that is off takes no focus.
    await expect(pick).toBeEnabled();
    await pick.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('option')).toHaveCount(3);
    await shot(page, 'order-pick');
    await page.getByRole('option', { name: /4 Lake View/ }).click();
    await expect(window.locator('strong').last()).toHaveText('₹1,299.00');
    await shot(page, 'order');
    await window.getByRole('switch').click();

    // The buyer deletes it at the same moment: nothing is made, the choice is offered again.
    await withDb((db) => db.query("DELETE FROM shop_customer_addresses WHERE contact_id=$1 AND line1='4 Lake View'", [asha]));
    await window.getByRole('button', { name: o.create, exact: true }).click();
    await expect(page.getByText(t.gone)).toBeVisible();
    await expect(pick).toContainText(t.noAddress);
    await pick.click();
    await page.getByRole('option', { name: /12 MG Road/ }).click();
    let body: Record<string, unknown> = {};
    await page.route('**/api/commerce/orders', async (route) => {
      if (route.request().method() === 'POST') body = route.request().postDataJSON() as Record<string, unknown>;
      await route.continue();
    });
    await window.getByRole('button', { name: o.create, exact: true }).click();
    await expect.poll(() => body.address_id).toBeTruthy();
    expect(Object.keys(body).sort()).toEqual(['address_id', 'client_request_id', 'contact_id', 'lines', 'note']);
    expect(JSON.stringify(body)).not.toContain('MG Road');
    await expect(page.locator('address').getByText('12 MG Road')).toBeVisible({ timeout: 90_000 });
    await shot(page, 'order-made');
    const made = await withDb(async (db) => (await db.query("SELECT total_minor::int AS total, shipping_minor::int AS shipping, shipping_address->>'city' AS city FROM orders WHERE account_id=$1", [shop.accountId])).rows);
    expect(made).toEqual([{ total: 129900, shipping: 0, city: 'Bengaluru' }]);
  });

  test('a member with masked numbers reads the addresses only, and "Deliver to" works', async ({ page }) => {
    await save(asha, '12 MG Road', 'Bengaluru', 'Call 9812345678 at the gate');
    await withDb((db) => db.query('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [shop.accountId, agent.id]));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await open(page, agent, `/contacts/${asha}`);
    await expect(rows(page)).toContainText('12 MG Road', { timeout: 90_000 });
    await expect(section(page)).toContainText(t.masked);
    await expect(section(page)).not.toContainText('9812345678');
    await expect(section(page).getByRole('button')).toHaveCount(0);
    await section(page).scrollIntoViewIfNeeded();
    await shot(page, 'masked');
    await page.goto('/commerce/orders');
    const window = await newOrder(page, 'Asha');
    await window.getByRole('combobox', { name: t.deliverTo }).click();
    await expect(page.getByRole('option', { name: /12 MG Road/ })).toBeVisible();
  });

  test('switched off: no addresses on the contact, no "Deliver to", and nothing is asked', async ({ page }) => {
    // The server sends no `contact_addresses` while the switch is off (contact-addresses.integration.test.ts); the browser learns it from nowhere else.
    for (const url of [`**/api/contacts/${asha}`, '**/api/commerce/orders/manual-options?*']) await page.route(url, async (route) => {
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      delete body.contact_addresses;
      await route.fulfill({ response, json: body });
    });
    const asked: string[] = [];
    page.on('request', (request) => { if (/\/addresses/.test(request.url())) asked.push(request.url()); });
    await save(asha, '12 MG Road', 'Bengaluru');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await open(page, agent, `/contacts/${asha}`);
    await expect(page.locator('#ct-orders')).toBeVisible({ timeout: 90_000 });
    await expect(page.locator('#ct-payments')).toBeVisible();
    await expect(section(page)).toHaveCount(0);
    await page.goto('/commerce/orders');
    const window = await newOrder(page, 'Asha');
    await expect(window.getByText('Face oil').first()).toBeVisible();
    await expect(window.getByText(t.deliverTo, { exact: true })).toHaveCount(0);
    expect(asked).toEqual([]);
  });

  test('a phone, dark and right to left', async ({ page }) => {
    await save(asha, 'Flat 1204, Tower B, Prestige Shantiniketan, Whitefield Main Road, near the metro station', 'Bengaluru', 'Leave it with the guard');
    await save(asha, '4 Lake View', 'Mysuru');
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, agent, `/contacts/${asha}`);
    await expect(rows(page)).toHaveCount(2, { timeout: 90_000 });
    await section(page).evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await noSideScroll(page);
    await shot(page, 'phone');
    await rows(page).first().getByRole('button').first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await noSideScroll(page);
    await shot(page, 'phone-form');
    await page.keyboard.press('Escape');

    await page.route('**/api/account/locale', (route) => route.fulfill({
      json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
    }));
    await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(rows(page)).toHaveCount(2, { timeout: 90_000 });
    await section(page).evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark');
    await rows(page).first().getByRole('button').first().click();
    await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(9);
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-form');
    await page.keyboard.press('Escape');
    await page.goto('/commerce/orders');
    const window = await newOrder(page, 'Asha');
    await expect(window.locator('#new-order-address')).toBeEnabled();
    await window.locator('#new-order-address').click();
    await page.getByRole('option').nth(1).click();
    await noSideScroll(page);
    await shot(page, 'phone-ar-dark-order');
  });
});
