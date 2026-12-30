import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';
import { pickOption, pickTomorrow } from './ui';

// Backlog 75: product templates in the editor and in the campaign wizard, at 1440 and 320 pixels. The campaign is scheduled for
// tomorrow, so nothing is sent. Numbers, catalogues, templates and the contact are this spec's own.

const KINDS = ['product', 'product_list', 'catalog'];
const NAMES = KINDS.map((kind) => `shopspec_${kind}`);
const WABA = 'shopspec-waba';
const CATALOGS = ['750000000001', '750000000002'];
const LONG = 'Handwoven cotton kurta with block print, extra long sleeves and side pockets';

async function db(sql: string, values: unknown[]) {
  const client = await testDatabase();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}
async function cleanUp() {
  const { accountA, runId } = fixtures();
  await db('DELETE FROM broadcasts WHERE account_id=$1 AND (template_name=ANY($2) OR name=$3)', [accountA, NAMES, `Shop ${runId}`]);
  await db('DELETE FROM message_templates WHERE account_id=$1 AND name=ANY($2)', [accountA, NAMES]);
  await db('DELETE FROM products WHERE account_id=$1 AND retailer_id LIKE $2', [accountA, 'SHOPSPEC-%']);
  await db('DELETE FROM whatsapp_catalogs WHERE account_id=$1 AND catalog_id=ANY($2)', [accountA, CATALOGS]);
  await db('DELETE FROM whatsapp_config WHERE account_id=$1 AND waba_id=$2', [accountA, WABA]);
  await db('DELETE FROM contacts WHERE account_id=$1 AND name=$2', [accountA, `Shop ${runId}`]);
}

test.beforeEach(async () => {
  await cleanUp();
  const { accountA, users, runId } = fixtures();
  for (const [name, key, products] of [['Main shop', CATALOGS[0], [LONG, 'Blue mug']], ['Second shop', CATALOGS[1], ['Red cap']]] as const) {
    const [{ id }] = await db(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name)
      VALUES($1,$2,$3,$4,'e2e-only','connected',$5) RETURNING id`, [accountA, users.owner.id, `shopspec-${key}-${runId}`, WABA, name]);
    const [catalog] = await db('INSERT INTO whatsapp_catalogs(account_id,whatsapp_config_id,catalog_id) VALUES($1,$2,$3) RETURNING id', [accountA, id, key]);
    for (const product of products)
      await db("INSERT INTO products(account_id,catalog_row_id,retailer_id,name,price_minor,currency) VALUES($1,$2,$3,$4,49900,'INR')", [accountA, catalog.id, `SHOPSPEC-${product.slice(0, 4).trim()}`, product]);
  }
  for (const [i, kind] of KINDS.entries())
    await db(`INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status,template_kind,header_type,header_content,waba_id)
      VALUES($1,$2,$3,'Our new pieces are here','Marketing','en_US','APPROVED',$4,$5,$6,$7)`,
    [accountA, users.owner.id, NAMES[i], kind, kind === 'product_list' ? 'text' : null, kind === 'product_list' ? 'New this week' : null, WABA]);
  await db('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [accountA, users.owner.id, `Shop ${runId}`, `1628${String(Date.now()).slice(-7)}`]);
});
test.afterAll(cleanUp);

/** Both widths: the page does not scroll sideways. The pictures are for a reader. */
async function look(page: Page, info: TestInfo, name: string) {
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), { message: `${name} at ${width}` }).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), fullPage: true });
  }
}
const next = (page: Page) => page.getByRole('button', { name: 'Next', exact: true });
const pick = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`${name}(?!_)`) }).click();
async function toProducts(page: Page, template: string) {
  await page.goto('/broadcasts/new');
  await pick(page, template);
  await next(page).click();
  await page.getByRole('button', { name: /All contacts/ }).click();
  await next(page).click();
  await expect(next(page)).toBeDisabled();
}
const sender = (page: Page) => page.locator('#campaign-products-number');

test('the editor offers the three product kinds with their limits, counters and preview', async ({ page }, info) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.admin);
  await page.goto('/templates');
  await page.getByRole('button', { name: 'Add template', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  for (const [label, max, button] of [['One product', 160, 'View'], ['Several products', 1024, 'View items'], ['Full catalogue', 1024, 'View catalog']] as const) {
    await dialog.getByRole('radio', { name: label, exact: true }).click();
    await dialog.locator('#template-body').fill('Fresh colours');
    await expect(dialog.getByText(`13 / ${max}`)).toBeVisible();
    await expect(dialog.getByText(button, { exact: true })).toBeAttached();
    await expect(dialog.locator('#template-list-header')).toHaveCount(label === 'Several products' ? 1 : 0);
    await look(page, info, `editor-${label.replaceAll(' ', '-')}`);
  }
});

test('an agent schedules a campaign with sections of products; another number clears them', async ({ page }, info) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.agent);
  await page.goto('/broadcasts/new');
  await expect(page.getByRole('button', { name: new RegExp(NAMES[1]) })).toBeVisible();
  await look(page, info, 'step1');
  await toProducts(page, NAMES[1]);
  await pickOption(page, sender(page), /^Main shop/);
  await page.locator('#campaign-section-0').fill('For the festival season');
  await page.getByRole('option', { name: /Handwoven/ }).click();
  await expect(next(page)).toBeEnabled();
  await page.getByRole('button', { name: 'Add section' }).click();
  await expect(next(page)).toBeDisabled();
  await page.locator('#campaign-section-1').fill('Kitchen');
  await page.getByRole('option', { name: /Blue mug/ }).nth(1).click();
  await expect(next(page)).toBeEnabled();
  await look(page, info, 'step3-list');

  await pickOption(page, sender(page), /^Second shop/);
  await expect(next(page)).toBeDisabled();
  await expect(page.getByRole('option', { name: /Red cap/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /Blue mug/ })).toHaveCount(0);
  await page.locator('#campaign-section-0').fill('Caps');
  await page.getByRole('option', { name: /Red cap/ }).click();
  await next(page).click();

  const name = `Shop ${fixtures().runId}`;
  await page.getByPlaceholder('e.g., Summer Promo').fill(name);
  await expect(page.getByText('Send a test')).toHaveCount(0);
  await look(page, info, 'step4');
  await page.getByText('Schedule for later').click();
  await pickTomorrow(page, 'Send at');
  await page.getByRole('button', { name: 'Schedule campaign' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Schedule campaign' }).click();
  await expect(page).toHaveURL(/\/broadcasts\/[0-9a-f-]{36}$/);
  await expect.poll(async () => (await db("SELECT b.status, b.template_variables->'_send'->'products' AS products, c.display_name FROM broadcasts b JOIN whatsapp_config c ON c.id=b.whatsapp_config_id WHERE b.account_id=$1 AND b.name=$2", [fixtures().accountA, name]))[0])
    .toEqual({ status: 'scheduled', products: { sections: [{ title: 'Caps', productRetailerIds: ['SHOPSPEC-Red'] }] }, display_name: 'Second shop' });
});

test('one product and the full catalogue take one product each', async ({ page }, info) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.agent);
  for (const name of [NAMES[0], NAMES[2]]) {
    await toProducts(page, name);
    await pickOption(page, sender(page), /^Main shop/);
    await page.getByRole('option', { name: /Blue mug/ }).click();
    await page.getByRole('option', { name: /Handwoven/ }).click();
    await expect(page.locator('[role=option][aria-selected=true]').filter({ hasText: /SHOPSPEC/ })).toHaveCount(1);
    await expect(next(page)).toBeEnabled();
    await look(page, info, `step3-${name}`);
  }
});

test('a product template ends the A/B test, and a draft keeps its products and number', async ({ page }) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.agent);
  await page.goto('/broadcasts/new');
  const abTest = page.getByRole('switch', { name: /Test two messages/ });
  await abTest.click();
  await pick(page, NAMES[0]);
  await expect(abTest).toHaveCount(0);
  await next(page).click();
  await page.getByRole('button', { name: /All contacts/ }).click();
  await next(page).click();
  await pickOption(page, sender(page), /^Second shop/);
  await page.getByRole('option', { name: /Red cap/ }).click();
  await next(page).click();
  const name = `Shop ${fixtures().runId}`;
  await page.getByPlaceholder('e.g., Summer Promo').fill(name);
  await page.getByRole('button', { name: 'Save as draft' }).click();
  await expect(page).toHaveURL(/\/broadcasts$/);

  const [{ id }] = await db("SELECT id FROM broadcasts WHERE account_id=$1 AND name=$2 AND status='draft'", [fixtures().accountA, name]);
  await page.goto(`/broadcasts/new?from=${id}&draft=1`);
  await expect(page.getByRole('button', { name: new RegExp(`${NAMES[0]}(?!_)`) })).toHaveAttribute('aria-pressed', 'true');
  await expect(abTest).toHaveCount(0);
  await next(page).click();
  await next(page).click();
  await expect(sender(page)).toContainText('Second shop');
  await expect(page.getByRole('button', { name: 'Remove Red cap' })).toBeVisible();
  await expect(next(page)).toBeEnabled();
});
