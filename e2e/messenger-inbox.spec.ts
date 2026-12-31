import { randomInt, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp } from './ui';

// v2.3-f Facebook Messenger: Settings > Messenger and the inbox (the switch is on in scripts/e2e-server.cjs). Nothing reaches Meta: every
// server call with the made-up login code or Page token (e2e-msgr-...) is answered by scripts/e2e-whatsapp-code-stub.cjs, and Facebook's
// login window by page.route here. The refusals, the closed window and the taken Page are the server's own answers.

const digits = String(randomInt(1e9, 9e9)), TOKEN = 'e2e-msgr-page';
/** The login code and what the stub makes of it: Pages <LOGIN>01 to <LOGIN>12. */
const LOGIN = `7${digits}`, CODE = `e2e-msgr-${LOGIN}`;
let shop: Workspace, other: Workspace, member: SeededUser;
const pages = { ok: '', broken: '', spare: '' }, chats = { open: '', closed: '', broken: '' };

let encrypted: (text: string) => string;
const HOUR = 3_600_000;

async function addPage(workspace: Workspace, pageId: string, name: string, status = 'active') {
  return withDb(async (db) => (await db.query(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status,connected_by_user_id)
    VALUES($1,$2,$3,$4,ARRAY['pages_show_list','pages_manage_metadata','pages_messaging'],$5,$6) RETURNING id`,
  [workspace.accountId, pageId, name, encrypted(TOKEN), status, workspace.owner.id])).rows[0].id as string);
}

/** A chat of a person without a name whose last message came `ago` ms ago. */
async function addChat(page: string, text: string, ago: number, share?: string) {
  const at = new Date(Date.now() - ago), psid = String(randomInt(1e11, 9e11));
  return withDb(async (db) => {
    const id = async (sql: string, values: unknown[]) => (await db.query(`${sql} RETURNING id`, values)).rows[0].id as string;
    const contact = await id("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'',NULL)", [shop.accountId, shop.owner.id]);
    await db.query("INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id) VALUES($1,$2,'messenger',$3,$4)",
      [shop.accountId, contact, page, psid]);
    const chat = await id(`INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id,status,last_message_text,last_message_at)
      VALUES($1,$2,$3,'messenger',$4,'open',$5,$6)`, [shop.accountId, shop.owner.id, contact, page, text, at]);
    const message = `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_payload,created_at)
      VALUES($1,$2,'customer',$3,$4,$5,$6,$7)`;
    if (share) await db.query(message, [shop.accountId, chat, 'share', null, `m_share_${psid}`, { messenger: { url: share } }, new Date(at.getTime() - 60_000)]);
    await db.query(message, [shop.accountId, chat, 'text', text, `m_in_${psid}`, null, at]);
    return chat;
  });
}

test.beforeAll(async () => {
  [shop, other] = [await seedWorkspace('messenger'), await seedWorkspace('messenger-other')];
  // Imported only now: the module reads ENCRYPTION_KEY when it loads.
  encrypted = (await import('../src/lib/whatsapp/encryption')).encrypt;
  member = { ...shop.owner, id: randomUUID(), email: `agent-${shop.owner.email}` }; // the owner's password
  await withDb(async (db) => {
    await db.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"messenger":true}'::jsonb, '{}'::jsonb, 'e2e messenger', 'e2e@example.invalid')`, [shop.accountId]);
    await db.query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at)
      SELECT $2,$3,'E2E agent',password_hash,now() FROM auth_users WHERE id=$1`, [shop.owner.id, member.id, member.email]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [shop.accountId, member.id]);
    await db.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1,'E2E agent',$2,$3,'agent')", [member.id, member.email, shop.accountId]);
  });
  pages.ok = await addPage(shop, `81${digits}`, 'Shop Pune');
  pages.broken = await addPage(shop, `82${digits}`, 'Shop Delhi', 'token_invalid');
  pages.spare = await addPage(shop, `83${digits}`, 'Shop Goa');
  // Another workspace has the second Page of the login, so connecting it here is refused.
  await addPage(other, `${LOGIN}02`, 'Taken');
  chats.open = await addChat(pages.ok, 'Is the blue one in stock?', HOUR, 'https://www.facebook.com/e2e/posts/1');
  chats.closed = await addChat(pages.ok, 'I will think about it', 30 * HOUR);
  chats.broken = await addChat(pages.broken, 'Do you deliver to Delhi?', 2 * HOUR);
});
test.afterAll(async () => { await removeWorkspaces([shop.accountId, other.accountId], [shop.owner.id, other.owner.id, member.id]); });

const pageRow = (page: Page, name: string) => page.getByTestId('messenger-page-row').filter({ has: page.getByText(name, { exact: true }) });
const readOnly = (page: Page) => page.locator('[data-composer-read-only]');
const composer = (page: Page) => page.getByPlaceholder('Type a message');
const openChat = (page: Page, chat: string) => page.goto(`/inbox?c=${chat}`);

test('an admin connects, sees and disconnects Pages', async ({ page }) => {
  test.setTimeout(300_000);
  // Facebook's login window: the person agrees (or declines) and comes back with the state it was given.
  let answer = `code=${CODE}`;
  await page.route('https://www.facebook.com/**', async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    const back = `${asked.get('redirect_uri')}?${answer}&state=${encodeURIComponent(asked.get('state') ?? '')}`;
    await route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(back)})</script>` });
  });
  await login(page, shop.owner);
  await page.goto('/settings?tab=messenger');

  await expect(pageRow(page, 'Shop Pune')).toContainText('Connected');
  await expect(pageRow(page, 'Shop Delhi')).toContainText('Reconnect needed');
  await expect(pageRow(page, 'Shop Delhi').getByRole('button', { name: 'Reconnect' })).toBeEnabled();

  await pageRow(page, 'Shop Goa').getByRole('button', { name: 'More for Shop Goa' }).click();
  await page.getByRole('menuitem', { name: 'Disconnect' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Disconnect Shop Goa?');
  await confirmInApp(page, 'Cancel');
  await expect(pageRow(page, 'Shop Goa')).toContainText('Connected');
  await pageRow(page, 'Shop Goa').getByRole('button', { name: 'More for Shop Goa' }).click();
  await page.getByRole('menuitem', { name: 'Disconnect' }).click();
  await confirmInApp(page, 'Disconnect');
  await expect(pageRow(page, 'Shop Goa')).toContainText('Disconnected');

  // Declined on Facebook: said once, and taken out of the address.
  answer = 'error=access_denied';
  await page.getByRole('button', { name: 'Connect with Facebook' }).click();
  await expect(page.getByTestId('messenger-login-error')).toHaveText('You did not allow access on Facebook. Connect again and allow it to use Messenger here.');
  await expect(page).toHaveURL(/\/settings\?tab=messenger$/);

  answer = `code=${CODE}`;
  await page.getByRole('button', { name: 'Connect with Facebook' }).click();
  const picker = page.getByTestId('messenger-picker'), choice = picker.getByTestId('messenger-choice'), box = choice.getByRole('checkbox');
  await expect(choice).toHaveCount(12);
  await expect(page).toHaveURL(/\/settings\?tab=messenger$/);
  await expect(box.nth(11)).toBeDisabled();
  await expect(choice.nth(11)).toContainText('Your Facebook account may not manage messages');
  for (let i = 0; i < 10; i++) await box.nth(i).click();
  await expect(picker.getByRole('status')).toContainText('That is the most for one time (10).');
  await expect(picker.getByRole('button', { name: 'Connect 10 Pages' })).toBeEnabled();
  await expect(box.nth(10)).toBeDisabled();
  for (let i = 2; i < 10; i++) await box.nth(i).click();
  await expect(box.nth(10)).toBeEnabled();

  // The first is connected; the second is another workspace's, and stays ticked with the reason.
  await picker.getByRole('button', { name: 'Connect 2 Pages' }).click();
  await expect(pageRow(page, 'E2E Page 1')).toContainText('Connected');
  await expect(choice).toHaveCount(11);
  await expect(choice.first()).toContainText('This Page is connected to another workspace.');
  await expect(box.first()).toBeChecked();
  await expect(pageRow(page, 'E2E Page 2')).toHaveCount(0);
});

test('a member sees the Pages read-only', async ({ page }) => {
  await login(page, member);
  await page.goto('/settings?tab=messenger');
  await expect(pageRow(page, 'Shop Pune')).toContainText('Connected');
  await expect(page.getByText('Only administrators can change Messenger settings.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect with Facebook' })).toHaveCount(0);
  await expect(page.getByTestId('messenger-page-row').getByRole('button')).toHaveCount(0);
});

test('a Messenger chat is answered once, and a refused text is not lost', async ({ page }) => {
  test.setTimeout(240_000);
  const sends: Record<string, unknown>[] = [];
  // Counted on the way to the server: the body is readable only while the request is held.
  await page.route('**/api/whatsapp/send', async (route) => { sends.push(route.request().postDataJSON()); await route.continue(); });
  await login(page, member);
  await page.goto('/inbox');
  const row = page.locator(`[data-conversation-id="${chats.open}"]`);
  await expect(row).toContainText('Facebook user');
  await expect(row.locator('[data-channel="messenger"], [data-channel-glyph="messenger"]').first()).toBeVisible();
  await row.click();
  await expect(page.locator('[data-thread-who]')).toContainText('Facebook user');
  await expect(page.locator('[data-messenger-window="open"]')).toBeVisible();
  // The post the customer shared.
  await expect(page.getByRole('link', { name: 'Shared a post' })).toHaveAttribute('href', 'https://www.facebook.com/e2e/posts/1');

  const stored = (text: string) => withDb(async (db) => (await db.query('SELECT status, message_id FROM messages WHERE conversation_id=$1 AND content_text=$2', [chats.open, text])).rows);
  await composer(page).fill('Yes, two are left');
  await page.getByRole('button', { name: 'Send', exact: true }).dblclick();
  await expect.poll(() => stored('Yes, two are left')).toEqual([{ status: 'sent', message_id: expect.stringMatching(/^m_e2e_/) }]);
  expect(sends).toEqual([expect.objectContaining({ conversation_id: chats.open, content_text: 'Yes, two are left',
    client_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })]);

  // An admin disconnects the Page while the chat is open: the server refuses before it stores anything.
  const setPage = (status: string, token: string | null) => withDb((db) => db.query('UPDATE messenger_pages SET status=$2, page_token_enc=$3 WHERE id=$1', [pages.ok, status, token]));
  await setPage('disconnected', null);
  try {
    await composer(page).fill('Shall I keep one?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText(/^Failed to send: This Facebook Page is disconnected\./)).toBeVisible();
    await expect(composer(page)).toHaveValue('Shall I keep one?');
    expect(await stored('Shall I keep one?')).toEqual([]);
    expect(sends).toHaveLength(2);
  } finally {
    await setPage('active', encrypted(TOKEN));
  }
});

test('a chat after 24 hours is closed', async ({ page }) => {
  await login(page, member);
  await openChat(page, chats.closed);
  await expect(page.locator('[data-messenger-window="closed"]')).toHaveText('The 24-hour reply window is closed. It opens again when the customer writes.');
  await expect(page.getByPlaceholder('Reply window closed')).toBeDisabled();
  await expect(composer(page)).toHaveCount(0);
});

test('a Page that needs reconnecting: a banner, and a read-only chat that still takes notes', async ({ page }) => {
  await login(page, shop.owner);
  await openChat(page, chats.broken);
  const banner = page.locator('[data-messenger-banner="messenger_token_invalid"]');
  await expect(banner).toContainText('Shop Delhi: Facebook ended the access to this Page.');
  await expect(banner.getByRole('link', { name: 'Open Messenger settings' })).toHaveAttribute('href', '/settings?tab=messenger');
  await expect(readOnly(page)).toContainText('Facebook ended the access to this Page.');
  await expect(composer(page)).toHaveCount(0);

  await page.getByRole('radio', { name: 'Note' }).click();
  await page.getByRole('textbox', { name: 'Internal note' }).fill('Call her back');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect.poll(() => withDb(async (db) => (await db.query('SELECT body FROM conversation_notes WHERE conversation_id=$1', [chats.broken])).rows)).toEqual([{ body: 'Call her back' }]);
});

test('with Messenger off there is no settings tab, no banner and no reply box', async ({ page }) => {
  // One server has one state of MESSENGER_ENABLED, so its answer is changed here to what the route gives while it is off: no `messenger` key.
  await page.route('**/api/account/channels', async (route) => {
    const response = await route.fetch();
    const { messenger, ...state } = await response.json();
    expect(messenger).toBeTruthy();
    await route.fulfill({ response, json: state });
  });
  await login(page, shop.owner);
  await openChat(page, chats.broken);
  await expect(page.locator('[data-thread-who]')).toContainText('Facebook user');
  await expect(readOnly(page)).toHaveText("You can read Messenger chats here. To reply, use your Facebook Page's inbox.");
  await expect(composer(page)).toHaveCount(0);
  await expect(page.locator('[data-messenger-banner]')).toHaveCount(0);

  await page.goto('/settings?tab=whatsapp');
  const rail = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(rail.getByRole('button', { name: 'Instagram', exact: true })).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Messenger', exact: true })).toHaveCount(0);
});
