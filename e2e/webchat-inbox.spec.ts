import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// v1.2-w3 website chat in the team inbox (WEBCHAT_ENABLED=true comes from scripts/e2e-server.cjs). A
// visitor writes through the public API, an agent answers from the All inbox, the visitor's poll gets
// the reply and the ticks follow. Everything it seeds is removed again: a workspace with a widget
// keeps /inbox on the All view, which other specs expect not to happen.

const KEY = `wk_${randomBytes(18).toString('base64url')}`;
let widgetId = '';

async function removeWebchat() {
  const { accountA } = fixtures();
  const db = await testDatabase();
  try {
    const { rows } = await db.query<{ contact_id: string }>(
      "SELECT contact_id FROM conversations WHERE account_id=$1 AND web_widget_id=$2", [accountA, widgetId]);
    await db.query('DELETE FROM conversations WHERE account_id=$1 AND web_widget_id=$2', [accountA, widgetId]);
    await db.query('DELETE FROM web_visitors WHERE account_id=$1 AND web_widget_id=$2', [accountA, widgetId]);
    await db.query('DELETE FROM web_widgets WHERE account_id=$1 AND id=$2', [accountA, widgetId]);
    await db.query('DELETE FROM contacts WHERE account_id=$1 AND id = ANY($2::uuid[])', [accountA, rows.map((row) => row.contact_id)]);
    await db.query("DELETE FROM account_entitlement_overrides WHERE account_id=$1 AND reason='e2e web chat'", [accountA]);
  } finally {
    await db.end();
  }
}

test.beforeAll(async () => {
  const { accountA } = fixtures();
  const db = await testDatabase();
  try {
    await db.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'e2e web chat', 'e2e@example.invalid') ON CONFLICT (account_id) DO NOTHING`, [accountA]);
    widgetId = (await db.query<{ id: string }>(
      'INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id',
      [accountA, `E2E site ${KEY.slice(3, 9)}`, KEY, ['shop.example.com']])).rows[0].id;
  } finally {
    await db.end();
  }
});

test.afterAll(removeWebchat);

async function statusOf(text: string): Promise<string | undefined> {
  const db = await testDatabase();
  try {
    return (await db.query<{ status: string }>(`SELECT m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
      WHERE c.web_widget_id=$1 AND m.content_text=$2`, [widgetId, text])).rows[0]?.status;
  } finally {
    await db.end();
  }
}

test('an agent answers a website visitor from the inbox and the ticks follow', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000);
  const api = `/api/public/webchat/${KEY}`;
  const headers = { Origin: baseURL! };
  const visitor = async (client: APIRequestContext) => {
    const opened = await client.post(`${api}/session`, { headers, data: { page_url: 'https://shop.example.com/pricing' } });
    expect(opened.status()).toBe(201);
    const auth = { ...headers, Authorization: `Bearer ${(await opened.json()).visitor_token}` };
    const sent = await client.post(`${api}/messages`, { headers: auth, data: { text: 'Do you ship to Pune?', client_message_id: randomUUID() } });
    expect(sent.status()).toBe(201);
    return auth;
  };
  const auth = await visitor(request);

  await login(page, fixtures().users.agent);
  await page.goto('/inbox');
  // The workspace has a widget, so the All view stays although only WhatsApp is enabled.
  await expect(page.locator('[data-inbox-scope="all"]')).toBeVisible();
  await page.getByText('Do you ship to Pune?').first().click();
  const composer = page.getByPlaceholder('Type a message');
  await expect(composer).toBeVisible();
  await expect(page.locator('[data-channel="webchat"], [data-channel-glyph="webchat"]').first()).toBeVisible();

  // Photos and PDFs only, and none of WhatsApp's tools.
  await page.getByRole('button', { name: 'Attach media' }).click();
  await expect(page.getByRole('menuitem', { name: 'Photo', exact: true })).toBeVisible();
  for (const name of ['Video', 'Voice note', 'Location', 'Media library'])
    await expect(page.getByRole('menuitem', { name, exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'More', exact: true }).last().click();
  // Nothing of WhatsApp's is left, and no heading without items.
  await expect(page.getByRole('menu').getByText('Add', { exact: true })).toBeVisible();
  for (const heading of ['Send', 'Compose', 'Follow-up'])
    await expect(page.getByRole('menu').getByText(heading, { exact: true })).toBeHidden();
  await expect(page.locator('[data-composer-templates], [data-follow-up-schedule]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await composer.fill('Yes, in two days');
  await composer.press('Enter');
  await expect.poll(() => statusOf('Yes, in two days')).toBe('sent');

  const polled = await request.get(`${api}/messages`, { headers: auth });
  expect((await polled.json()).messages.map((m: { from: string; text: string }) => [m.from, m.text]))
    .toEqual([['visitor', 'Do you ship to Pune?'], ['team', 'Yes, in two days']]);
  expect(await statusOf('Yes, in two days')).toBe('delivered');
  expect((await request.post(`${api}/read`, { headers: auth, data: {} })).status()).toBe(200);
  expect(await statusOf('Yes, in two days')).toBe('read');
  // The contact panel (closed at this width) says where the visitor was.
  await page.getByRole('button', { name: /^Website visitor: / }).first().click();
  await expect(page.locator('[data-contact-panel]').filter({ visible: true }).locator('[data-visit-fact="page"]')).toContainText('shop.example.com/pricing');
});
