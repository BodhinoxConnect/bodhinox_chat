import { randomInt } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login } from './fixtures';
import { drainMessengerMessage, removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// v2.3-g flows and the AI on Messenger: MESSENGER_AUTOMATION_ENABLED is on in scripts/e2e-server.cjs. The customer's messages and their
// answers run in a child process (drainMessengerMessage), where a fake Meta takes every send; the AI is the dev server's local stub.

const digits = String(randomInt(1e9, 9e9));
/** The Page with an agent and the one without: Meta's ids, and ours. */
const PAGES = { ai: `84${digits}`, quiet: `85${digits}` };
let shop: Workspace;

test.beforeAll(async () => {
  shop = await seedWorkspace('messenger-flows');
  // Imported only now: the module reads ENCRYPTION_KEY when it loads.
  const { encrypt } = await import('../src/lib/whatsapp/encryption');
  await withDb(async (db) => {
    await db.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"messenger":true}'::jsonb, '{}'::jsonb, 'e2e messenger flows', 'e2e@example.invalid')`, [shop.accountId]);
    for (const [pageId, name] of [[PAGES.ai, 'Shop Pune'], [PAGES.quiet, 'Shop Goa']])
      await db.query(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status,connected_by_user_id)
        VALUES($1,$2,$3,$4,ARRAY['pages_show_list','pages_manage_metadata','pages_messaging'],'active',$5)`,
      [shop.accountId, pageId, name, encrypt('e2e-msgr-page'), shop.owner.id]);
    await db.query(`INSERT INTO ai_configs(account_id,provider,model,base_url,api_key,is_active,auto_reply_enabled,created_by)
      VALUES($1,'openai_compatible','e2e-model',$2,$3,true,false,$4)`,
    [shop.accountId, `http://127.0.0.1:${process.env.E2E_AI_PORT || 3126}/v1`, encrypt('e2e-only-ai-key'), shop.owner.id]);
  });
});
test.afterAll(async () => {
  await withDb((db) => db.query("DELETE FROM webhook_receipts WHERE provider='meta_messenger' AND payload->>'pageId' = ANY($1::text[])", [Object.values(PAGES)]));
  await removeWorkspaces([shop.accountId], [shop.owner.id]);
});

/** A new person writes to the Page and everything that follows runs; gives back their chat and what was answered. */
async function customerWrites(pageId: string, text: string) {
  const psid = String(randomInt(1e11, 9e11));
  drainMessengerMessage({ accountId: shop.accountId, pageId, psid, text });
  return withDb(async (db) => {
    const chat = (await db.query<{ id: string }>(`SELECT v.id FROM conversations v JOIN contact_channel_identities i ON i.account_id=v.account_id
      AND i.contact_id=v.contact_id AND i.messenger_page_id=v.messenger_page_id WHERE v.account_id=$1 AND i.external_id=$2`, [shop.accountId, psid])).rows[0].id;
    const answers = (await db.query<{ text: string; ai: boolean; status: string }>(`SELECT content_text AS text, ai_generated AS ai, status FROM messages
      WHERE conversation_id=$1 AND sender_type='bot' ORDER BY created_at, id`, [chat])).rows;
    return { chat, answers };
  });
}
const openChat = async (page: Page, chat: string) => {
  await page.goto(`/inbox?c=${chat}`);
  await expect(page.locator('[data-messenger-window="open"]')).toBeVisible();
};
const notice = (page: Page) => page.getByTestId('automated-notice');

test('an admin turns the AI on for one Page: it answers there, and the other Page stays with the team', async ({ page }) => {
  test.setTimeout(300_000);
  await login(page, shop.owner);
  await page.goto('/settings?tab=ai-channels');
  const row = (name: string) => page.getByRole('switch', { name: `AI answers on ${name}` });
  const all = page.getByRole('switch', { name: 'AI replies on Messenger' });
  await expect(all).not.toBeChecked();
  await expect(row('Shop Pune')).not.toBeChecked();
  await row('Shop Pune').click();
  await expect(page.getByText('The AI is off on Messenger. Turn it on above.')).toBeVisible();

  // Meta's advice comes first; closed without a choice, nothing is on.
  await all.click();
  await expect(notice(page)).toContainText('Say that this is an automated assistant');
  await page.keyboard.press('Escape');
  await expect(notice(page)).toBeHidden();
  await expect(all).not.toBeChecked();
  await all.click();
  await notice(page).getByRole('button', { name: 'Add and turn on' }).click();
  await expect(all).toBeChecked();
  await expect(page.getByText(/^AI answers here with /)).toHaveCount(1);
  await expect(row('Shop Goa')).not.toBeChecked();

  const answered = await customerWrites(PAGES.ai, 'Are you open today?');
  expect(answered.answers).toEqual([{ text: 'Hello from Bodhinox AI (e2e stub).', ai: true, status: 'sent' }]);
  const silent = await customerWrites(PAGES.quiet, 'Are you open today?');
  expect(silent.answers).toEqual([]);

  // The inbox says the AI is replying only where it does.
  await openChat(page, answered.chat);
  await expect(page.getByText('Hello from Bodhinox AI (e2e stub).').last()).toBeVisible();
  await expect(page.locator('[data-khaga-chip="on"]')).toBeVisible();
  // A person takes the chat, and gives it back.
  await page.locator('[data-khaga-chip]').click();
  await page.locator('[data-khaga-action="takeOver"]').click();
  await expect(page.locator('[data-khaga-chip="paused"]')).toBeVisible();
  await page.locator('[data-khaga-chip]').click();
  await page.locator('[data-khaga-action="handBack"]').click();
  await expect(page.locator('[data-khaga-chip="on"]')).toBeVisible();
  const pagesRead = page.waitForResponse((response) => response.url().endsWith('/api/ai/channels'));
  await openChat(page, silent.chat);
  await pagesRead;
  await expect(page.getByPlaceholder('Type a message')).toBeVisible();
  await expect(page.locator('[data-khaga-chip]')).toHaveCount(0);
});

test('an admin makes a Messenger flow and sets it live: it answers before the AI, until a person pauses it', async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, shop.owner);
  await page.goto('/settings?tab=messenger');
  await expect(page.getByTestId('messenger-flows-empty')).toBeVisible();
  await page.getByTestId('messenger-new-flow').click();
  await page.getByLabel('Name', { exact: true }).fill('Opening hours');
  await page.getByRole('button', { name: 'Create flow' }).click();
  await expect(page).toHaveURL(/\/flows\/messenger\/[0-9a-f-]{36}$/);
  await page.getByTestId('editor-more').click();
  await page.getByRole('menuitemradio', { name: 'Simple builder' }).click();

  const steps = page.getByTestId('basic-builder').getByRole('navigation', { name: 'Steps' });
  await steps.getByRole('button', { name: 'Message', exact: true }).click();
  await page.getByTestId('step-editor').getByLabel('Text sent to the customer').fill('We are open from 9 to 6.');
  await expect(page.getByTestId('step-phone')).toContainText('We are open from 9 to 6.');
  // Steps of other channels are not offered.
  await steps.getByRole('button', { name: 'More steps' }).click();
  await expect(page.getByRole('menuitem', { name: 'Ask question' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /template/i })).toHaveCount(0);
  await page.keyboard.press('Escape');

  const setLive = page.getByTestId('flow-version-bar').getByRole('button', { name: 'Set live', exact: true });
  await setLive.click();
  await notice(page).getByLabel('Text for the customer').fill('I am an automated assistant.');
  await notice(page).getByRole('button', { name: 'Add as first message' }).click();
  await expect(steps.getByText('Then… (2)')).toBeVisible();
  await setLive.click();
  await expect(page.getByTestId('flow-status').getByText('Live v1')).toBeVisible();

  const { chat, answers } = await customerWrites(PAGES.ai, 'Hi');
  expect(answers).toEqual([{ text: 'I am an automated assistant.', ai: false, status: 'sent' }, { text: 'We are open from 9 to 6.', ai: false, status: 'sent' }]);
  await openChat(page, chat);
  await expect(page.getByText('We are open from 9 to 6.').last()).toBeVisible();
  await page.locator('[data-thread-more]').click();
  await page.getByRole('menuitem', { name: 'Pause automation' }).click();
  await expect(page.locator('[data-automation-banner]')).toBeVisible();

  await page.goto('/settings?tab=messenger');
  const listed = page.getByTestId('messenger-flow-row');
  await expect(listed).toHaveCount(1);
  await expect(listed).toContainText('Opening hours');
  await expect(listed).toContainText('Live');
  // It has its own list: the main one shows only the other channels' automations.
  const others = await page.request.get('/api/flows');
  expect(((await others.json()) as { flows: { name: string }[] }).flows.map((flow) => flow.name)).not.toContain('Opening hours');
});
