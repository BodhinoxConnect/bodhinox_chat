import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { generate } from 'otplib';
import { login } from './fixtures';
import { eventually, removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { pickOption } from './ui';

// v2.3-c login codes by SMS: the team's switch, and a shop that sends its buyers' codes by SMS (the switches are on in
// scripts/e2e-server.cjs). No code is asked for, the system has no SMS account here, and the shop's stored key is made up.

let shop: Workspace;
const run = randomBytes(4).toString('hex'), handle = `e2e-sms-${run}`, TEMPLATE = 'Checkout code';

test.beforeAll(async () => {
  shop = await seedWorkspace('sms-codes');
  await withDb(async (db) => {
    const id = async (sql: string, values: unknown[]) => (await db.query(`${sql} RETURNING id`, values)).rows[0].id as string;
    await db.query(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,legal_name,state_code,document_prefix)
      VALUES($1,'INR',true,1800,true,'E2E SMS Store','29','RCPT')`, [shop.accountId]);
    await db.query("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [shop.accountId, handle]);
    await db.query(`INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id)
      VALUES($1,'exotel','e2e-not-a-key','e2e-made-up','in','1234567890123')`, [shop.accountId]);
    const sender = await id(`INSERT INTO sms_senders(account_id,header,"use") VALUES($1,'E2ECOD','service')`, [shop.accountId]);
    await db.query(`INSERT INTO sms_templates(account_id,sender_id,name,body,variables,dlt_template_id,category,is_code,tested_at)
      VALUES($1,$2,$3,'Your code is {#numeric#}. E2E','[{"name":"code","tag":"numeric"}]','1107160000000000003','service_implicit',true,now())`, [shop.accountId, sender, TEMPLATE]);
  });
});
test.afterAll(async () => { await removeWorkspaces([shop.accountId], [shop.owner.id]); });

test('a shop chooses its SMS template, and its buyers read that the code comes by SMS', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, shop.owner);
  await page.goto('/commerce/store');
  const change = page.getByRole('button', { name: 'Change: Ordering' }), dialog = page.getByRole('dialog');
  await change.click();
  await pickOption(page, dialog.getByRole('combobox', { name: 'Codes by SMS' }), new RegExp(`^${TEMPLATE}`));
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('SMS code', { exact: true })).toBeVisible();
  await page.reload();
  await change.click();
  await expect(dialog.getByRole('combobox', { name: 'Codes by SMS' })).toContainText(TEMPLATE);

  await page.goto(`/s/${handle}/account`);
  await expect(page.getByText('We will send you a code by SMS to sign in.')).toBeVisible();
  await expect(page.getByLabel('Your Indian mobile number, with +91')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send code by SMS' })).toBeVisible();
  await expect(page.locator('main')).not.toContainText('WhatsApp');
});

// Last: from here on this owner signs in with a second step.
test('the owner refuses codes by SMS for the team, and that stays after a reload', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, shop.owner);
  // The rule asks for an owner with a second step of their own: an authenticator.
  await page.goto('/mfa');
  await page.locator('#currentPassword').fill(shop.owner.password);
  await page.getByRole('button', { name: 'Set up authenticator' }).click();
  await page.locator('#code').fill(await generate({ secret: (await page.locator('code').textContent())!.trim() }));
  await page.getByRole('button', { name: 'Verify and enable' }).click();
  await page.getByRole('button', { name: 'I saved my recovery codes' }).click();

  await page.goto('/settings?tab=security');
  const allow = page.getByRole('switch', { name: 'Allow codes by SMS' });
  // The card reads the rule and every member's second step before it shows.
  await expect(allow).toBeChecked({ timeout: 60_000 });
  await allow.click();
  await eventually(() => withDb(async (db) => (await db.query('SELECT 1 FROM account_security_settings WHERE account_id=$1 AND NOT mfa_allow_sms', [shop.accountId])).rowCount));
  await page.reload();
  await expect(allow).not.toBeChecked({ timeout: 60_000 });
});
