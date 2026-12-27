import { randomInt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { pickOption, pickTomorrow } from './ui';

// v2.3-d the backup SMS of a WhatsApp campaign and of an order message, v2.3-e the email after it (the switches are on in scripts/e2e-server.cjs). Nothing can
// leave: no worker runs, the campaign starts tomorrow, and the stored SMS key is made up and cannot be read.

const SERVICE = 'Order ready', NOTICE = 'e2e_order_ready';
let shop: Workspace, serviceId: string;

test.beforeAll(async () => {
  shop = await seedWorkspace('backup');
  await withDb(async (db) => {
    const id = async (sql: string, values: unknown[]) => (await db.query(`${sql} RETURNING id`, values)).rows[0].id as string;
    await db.query(`INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id)
      VALUES($1,'exotel','e2e-not-a-key','e2e-made-up','in','1234567890123')`, [shop.accountId]);
    const sender = await id(`INSERT INTO sms_senders(account_id,header,"use") VALUES($1,'E2ESER','service')`, [shop.accountId]);
    serviceId = await id(`INSERT INTO sms_templates(account_id,name,body,variables,dlt_template_id,category,sender_id,tested_at)
      VALUES($1,$2,'Your order {#alphanumeric#} is ready for pickup.','[{"name":"order","tag":"alphanumeric"}]','1107160000000000002','service_implicit',$3,now())`,
      [shop.accountId, SERVICE, sender]);
    await db.query(`INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status) VALUES($1,$2,$3,'Your order is ready.','Utility','en_US','APPROVED')`,
      [shop.accountId, shop.owner.id, NOTICE]);
    // The order messages show once the store has its currency.
    await db.query(`INSERT INTO commerce_settings(account_id,currency) VALUES($1,'INR')`, [shop.accountId]);
    const run = randomInt(1000, 10000);
    for (const [i, name] of ['Asha', 'Bina'].entries()) {
      await db.query('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [shop.accountId, shop.owner.id, name, `9198765${run}${i}`]);
    }
  });
});
test.afterAll(async () => { await removeWorkspaces([shop.accountId], [shop.owner.id]); });

test('a WhatsApp campaign keeps the backup SMS chosen on its last step', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, shop.owner);
  await page.goto('/broadcasts/new');
  const next = page.getByRole('button', { name: 'Next', exact: true });
  await page.getByRole('button', { name: new RegExp(NOTICE) }).click();
  await next.click();
  await page.getByRole('button', { name: /All contacts/ }).click();
  await next.click();
  await next.click();

  await page.getByPlaceholder('e.g., Summer Promo').fill('E2E backup');
  await page.getByText('Schedule for later').click();
  await pickTomorrow(page, 'Send at');
  const backup = page.getByTestId('backup-sms');
  await backup.getByRole('switch', { name: 'If WhatsApp cannot deliver, send an SMS' }).click();
  await pickOption(page, backup.getByRole('combobox', { name: 'Template' }), new RegExp(`^${SERVICE}`));
  await backup.getByLabel('Text', { exact: true }).fill('A-1042');
  await expect(backup.getByTestId('sms-preview')).toContainText('Your order A-1042 is ready for pickup.');
  await expect(page.getByText('Up to 2 people may get an SMS from your own SMS account.')).toBeVisible();
  await page.getByRole('button', { name: 'Schedule campaign' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Schedule campaign' }).click();

  await expect(page).toHaveURL(/\/broadcasts\/[0-9a-f-]{36}$/);
  await expect(page.getByText(/^Scheduled for /)).toBeVisible({ timeout: 60_000 });
  const stored = await withDb(async (db) => (await db.query(`SELECT status, fallback_rule AS rule, fallback_max AS max,
      (SELECT count(*)::int FROM sms_messages m WHERE m.account_id=b.account_id) AS sms FROM broadcasts b WHERE account_id=$1`, [shop.accountId])).rows);
  expect(stored).toMatchObject([{ status: 'scheduled', max: 1000, sms: 0,
    rule: { steps: [{ channel: 'sms', template_id: serviceId, values: { order: { type: 'static', value: 'A-1042' } } }] } }]);
});

test('a WhatsApp campaign keeps the backup SMS and the email after it', async ({ page }) => {
  test.setTimeout(180_000);
  await withDb((db) => db.query(`INSERT INTO shop_marketing_settings(account_id,sender_name,sender_address) VALUES($1,'E2E Store','1 Main Road, Pune')`, [shop.accountId]));
  await login(page, shop.owner);
  await page.goto('/broadcasts/new');
  const next = page.getByRole('button', { name: 'Next', exact: true });
  await page.getByRole('button', { name: new RegExp(NOTICE) }).click();
  await next.click();
  await page.getByRole('button', { name: /All contacts/ }).click();
  await next.click();
  await next.click();

  await page.getByPlaceholder('e.g., Summer Promo').fill('E2E backup email');
  await page.getByText('Schedule for later').click();
  await pickTomorrow(page, 'Send at');
  const backup = page.getByTestId('backup-sms');
  await backup.getByRole('switch', { name: 'If WhatsApp cannot deliver, send an SMS' }).click();
  await pickOption(page, backup.getByRole('combobox', { name: 'Template' }), new RegExp(`^${SERVICE}`));
  await backup.getByLabel('Text', { exact: true }).fill('A-1042');
  await backup.getByRole('switch', { name: 'If the SMS also fails, send an email' }).click();
  // Marketing in every campaign, also with this Utility template.
  await expect(backup.getByText(/It goes only to people with email consent\./)).toBeVisible();
  // The confirmation stays closed until the email is complete.
  await page.getByRole('button', { name: 'Schedule campaign' }).click();
  await expect(backup.getByText('Enter a subject for the email.')).toBeVisible();
  await expect(backup.getByLabel('Subject', { exact: true })).toBeFocused();
  await backup.getByLabel('Subject', { exact: true }).fill('Your order is ready, ');
  await backup.getByRole('button', { name: 'Insert value in the subject' }).click();
  await page.getByRole('menuitem', { name: 'Contact field: Name' }).click();
  await expect(backup.getByLabel('Subject', { exact: true })).toHaveValue('Your order is ready, {{name}}');
  await backup.getByLabel('Email text', { exact: true }).fill('Pick up order A-1042 any day.');
  await expect(backup.getByTestId('email-preview')).toContainText('Pick up order A-1042 any day.');
  await expect(page.getByText('Up to 2 people may get an SMS from your own SMS account, or an email.')).toBeVisible();
  await page.getByRole('button', { name: 'Schedule campaign' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Schedule campaign' }).click();

  await expect(page).toHaveURL(/\/broadcasts\/[0-9a-f-]{36}$/);
  await expect(page.getByText(/^Scheduled for /)).toBeVisible({ timeout: 60_000 });
  const stored = await withDb(async (db) => (await db.query(`SELECT status, fallback_rule AS rule FROM broadcasts WHERE account_id=$1 AND name='E2E backup email'`, [shop.accountId])).rows);
  expect(stored).toMatchObject([{ status: 'scheduled', rule: { steps: [{ channel: 'sms', template_id: serviceId, values: { order: { type: 'static', value: 'A-1042' } } },
    { channel: 'email', subject: 'Your order is ready, {{name}}', text: 'Pick up order A-1042 any day.', values: { name: { type: 'field', value: 'name' } } }] } }]);
});

test('an order message keeps its backup SMS after a reload', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, shop.owner);
  await page.goto('/settings?tab=shop-customers&section=notifications');
  const row = page.getByRole('button', { name: /^Dispatched notice/ });
  const sheet = page.getByRole('dialog', { name: 'Dispatched notice' });
  await row.click();
  await sheet.getByRole('switch', { name: /send an SMS/ }).click();
  await pickOption(page, sheet.getByRole('combobox', { name: 'Template' }), new RegExp(`^${SERVICE}`));
  await sheet.getByLabel('Text', { exact: true }).fill('A-1042');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.reload();
  await expect(row).toContainText('On');
  await row.click();
  await expect(sheet.getByRole('switch', { name: /send an SMS/ })).toBeChecked();
  await expect(sheet.getByRole('combobox', { name: 'Template' })).toContainText(SERVICE);
  await expect(sheet.getByLabel('Text', { exact: true })).toHaveValue('A-1042');
});
