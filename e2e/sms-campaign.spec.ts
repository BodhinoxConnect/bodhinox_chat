import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { pickOption, pickTomorrow } from './ui';

// v2.3-b SMS campaigns, the Send SMS step and the public stop page (the SMS switches are on in scripts/e2e-server.cjs). Nothing can
// leave: no worker runs, the campaign starts tomorrow, and the stored key is made up and cannot be read.

const PROMO = 'Diwali offer', SERVICE = 'Order ready';
let shop: Workspace, promoId: string, serviceId: string;
const code = randomBytes(5).toString('hex');

test.beforeAll(async () => {
  shop = await seedWorkspace('sms');
  await withDb(async (db) => {
    const id = async (sql: string, values: unknown[]) => (await db.query(`${sql} RETURNING id`, values)).rows[0].id as string;
    await db.query(`INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id)
      VALUES($1,'exotel','e2e-not-a-key','e2e-made-up','in','1234567890123')`, [shop.accountId]);
    const template = async (name: string, use: string, category: string, dlt: string, body: string, variables: unknown, host: string | null) => {
      const sender = await id('INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,$3)', [shop.accountId, `E2E${use.slice(0, 3).toUpperCase()}`, use]);
      return id('INSERT INTO sms_templates(account_id,name,body,variables,dlt_template_id,category,sender_id,url_host,tested_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())',
        [shop.accountId, name, body, JSON.stringify(variables), dlt, category, sender, host]);
    };
    promoId = await template(PROMO, 'promotional', 'promotional', '1107160000000000001', 'Hi {#alphanumeric#}, 20% off until Sunday. Stop: {#url#}',
      [{ name: 'customer', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }], 'localhost');
    serviceId = await template(SERVICE, 'service', 'service_implicit', '1107160000000000002', 'Your order {#alphanumeric#} is ready for pickup.',
      [{ name: 'order', tag: 'alphanumeric' }], null);
    // Three agreed to promotional SMS, one was never asked, one stopped them.
    const people: [string, string | null, string | null][] = [['Asha', 'now()', null], ['Bina', 'now()', null], ['Chitra', 'now()', null], ['Dev', null, null], ['Esha', null, 'now()']];
    const run = 1000 + randomBytes(2).readUInt16BE() % 9000;
    for (const [i, [name, agreed, stopped]] of people.entries()) {
      const contact = await id(`INSERT INTO contacts(account_id,user_id,name,phone,sms_opted_in_at,sms_opted_out_at) VALUES($1,$2,$3,$4,${agreed ?? 'NULL'},${stopped ?? 'NULL'})`,
        [shop.accountId, shop.owner.id, name, `9198765${run}${i}`]);
      if (name === 'Asha') await db.query('INSERT INTO sms_opt_out_links(account_id,contact_id,code) VALUES($1,$2,$3)', [shop.accountId, contact, code]);
    }
  });
});
test.afterAll(async () => { await removeWorkspaces([shop.accountId], [shop.owner.id]); });

test('the owner schedules an SMS campaign: who gets it, who is left out, and nothing is sent', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, shop.owner);
  await page.goto('/broadcasts');
  await page.getByRole('button', { name: 'Add campaign' }).first().click();
  await page.getByRole('menuitem', { name: 'SMS campaign' }).click();
  const next = page.getByRole('button', { name: 'Next', exact: true });
  const step = (name: string) => expect(page.locator('li[aria-current="step"]')).toContainText(name);

  await expect(next).toBeDisabled();
  await page.getByText(PROMO, { exact: true }).click();
  await expect(page.getByRole('radio', { name: new RegExp(PROMO) })).toBeChecked();
  await next.click();
  await step('Audience');
  await page.getByRole('button', { name: /All contacts/ }).click();
  await next.click();

  // The stop link is chosen already: the template allows links to this host.
  await step('Values');
  await expect(page.getByRole('combobox', { name: 'stop' })).toContainText('Stop link');
  await expect(next).toBeDisabled();
  await page.getByLabel('Text', { exact: true }).fill('friend');
  await expect(page.getByTestId('sms-preview')).toContainText('Hi friend, 20% off until Sunday.');
  await next.click();

  await step('Time');
  await page.getByText('Schedule for later').click();
  await pickTomorrow(page, 'Send at');
  await next.click();

  await step('Check and send');
  await expect(page.getByText('people of 5 will get this SMS')).toBeVisible();
  await expect(page.getByText('2 people left out')).toBeVisible();
  await expect(page.getByText('1 have not agreed to promotional SMS')).toBeVisible();
  await expect(page.getByText('1 stopped SMS from you')).toBeVisible();
  await page.getByLabel('Name', { exact: true }).fill('E2E SMS');
  await page.getByRole('button', { name: 'Schedule campaign' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('Send this SMS to 3 people?');
  await ask.getByRole('button', { name: 'Schedule campaign' }).click();

  await expect(page).toHaveURL(/\/broadcasts\/[0-9a-f-]{36}$/);
  await expect(page.getByText(/^Scheduled for /)).toBeVisible();
  const stored = await withDb(async (db) => (await db.query(`SELECT b.channel, b.status, b.sms_template_id, b.audience_filter->>'type' AS audience, b.scheduled_at > now() AS later,
      (SELECT array_agg(c.name ORDER BY c.name) FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=b.id) AS people,
      (SELECT count(*)::int FROM broadcast_recipients r WHERE r.broadcast_id=b.id AND r.status<>'pending') AS started,
      (SELECT count(*)::int FROM sms_messages m WHERE m.account_id=b.account_id) AS sms,
      (SELECT count(*)::int FROM outbound_intents o WHERE o.account_id=b.account_id) AS intents
    FROM broadcasts b WHERE b.account_id=$1`, [shop.accountId])).rows);
  expect(stored).toEqual([{ channel: 'sms', status: 'scheduled', sms_template_id: promoId, audience: 'all', later: true, people: ['Asha', 'Bina', 'Chitra'], started: 0, sms: 0, intents: 0 }]);
});

test('the Send SMS step of a flow is added, filled, saved and there after a reload', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, shop.owner);
  await page.goto('/flows');
  await page.getByRole('button', { name: 'Add automation' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Start from scratch/ }).click();
  await dialog.getByPlaceholder('e.g. Welcome menu').fill('E2E SMS step');
  await dialog.getByRole('button', { name: 'Add blank flow' }).click();
  await expect(page.getByTestId('when-card')).toBeVisible();
  const simple = async () => {
    await page.getByTestId('editor-more').click();
    await page.getByRole('menuitemradio', { name: 'Simple builder' }).click();
  };
  await simple();

  const steps = page.getByTestId('basic-builder').getByRole('navigation', { name: 'Steps' });
  const editor = page.getByTestId('step-editor');
  await steps.getByRole('button', { name: 'More steps' }).click();
  await page.getByRole('menuitem', { name: 'Send SMS', exact: true }).click();
  await pickOption(page, editor.getByRole('combobox', { name: 'Template' }), new RegExp(`^${SERVICE}`));
  await editor.getByLabel('order', { exact: true }).fill('A-1042');
  await expect(editor.getByTestId('sms-preview')).toContainText('Your order A-1042 is ready for pickup.');
  await expect(page.locator('[data-save-state="saved"]')).toBeVisible();

  await page.reload();
  await simple();
  await steps.getByRole('button', { name: /^Send SMS/ }).first().click();
  await expect(editor.getByRole('combobox', { name: 'Template' })).toContainText(SERVICE);
  await expect(editor.getByLabel('order', { exact: true })).toHaveValue('A-1042');
  const [stored] = await withDb(async (db) => (await db.query(`SELECT n.config FROM flow_nodes n JOIN flows f ON f.id=n.flow_id WHERE f.account_id=$1 AND n.node_type='send_sms'`, [shop.accountId])).rows);
  expect(stored.config).toMatchObject({ sms_template_id: serviceId, values: { order: { type: 'static', value: 'A-1042' } } });
});

test('the public stop page stops the person only when the button is pressed', async ({ page }) => {
  const stopped = () => withDb(async (db) => (await db.query(`SELECT sms_opted_out_at IS NOT NULL AS stopped FROM contacts WHERE account_id=$1 AND name='Asha'`, [shop.accountId])).rows[0].stopped as boolean);
  await page.goto(`/u/${code}`);
  const stop = page.getByRole('button', { name: 'Stop SMS' });
  await expect(stop).toBeVisible();
  expect(await stopped()).toBe(false);
  await stop.click();
  await expect(page.getByText(/^Done\./)).toBeVisible();
  expect(await stopped()).toBe(true);
});
