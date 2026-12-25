import { expect, test, type Locator, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// A02 inbox writing tools (INBOX_COMPOSER_TOOLS_ENABLED comes from scripts/e2e-server.cjs): a private saved reply with a file,
// dropped and pasted files, starred and recently used templates. No file storage runs here, so /api/media/object is answered
// in the browser, and so is the one send: WhatsApp is never contacted. The rows are this spec's own.

const PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const NAME = 'Composertools';
const FILE = 'composertools-menu.png';
const TEMPLATES = ['composertools_new', 'composertools_mid', 'composertools_old'];
let conversationId = '';

async function db<T extends object>(sql: string, values: unknown[]) {
  const client = await testDatabase();
  try {
    return (await client.query<T>(sql, values)).rows;
  } finally {
    await client.end();
  }
}
async function cleanUp() {
  const { accountA } = fixtures();
  await db('DELETE FROM quick_replies WHERE account_id=$1 AND title LIKE $2', [accountA, `${NAME}%`]);
  await db('DELETE FROM message_templates WHERE account_id=$1 AND name=ANY($2)', [accountA, TEMPLATES]);
  await db('DELETE FROM media_objects WHERE account_id=$1 AND original_name=$2', [accountA, FILE]);
  await db('DELETE FROM contacts WHERE account_id=$1 AND name LIKE $2', [accountA, `${NAME}%`]);
}

test.beforeAll(async () => {
  await cleanUp();
  const { accountA, users } = fixtures();
  await db(`INSERT INTO media_objects(account_id,uploaded_by,object_key,bucket,content_type,byte_size,original_name,in_library)
    VALUES($1,$2,$3,'chat-media','image/png',$4,$5,true)`, [accountA, users.agent.id, `account-${accountA}/library/${FILE}`, PHOTO.length, FILE]);
  for (const [age, name] of TEMPLATES.entries())
    await db(`INSERT INTO message_templates(account_id,user_id,name,body_text,language,status,created_at)
      VALUES($1,$2,$3,'Hello from us','en_US','APPROVED',NOW() + INTERVAL '1 hour' - $4 * INTERVAL '1 minute')`, [accountA, users.owner.id, name, age]);
  const [contact] = await db<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
    [accountA, users.owner.id, `${NAME} customer`, `9188${String(Date.now()).slice(-8)}`]);
  [{ id: conversationId }] = await db<{ id: string }>(
    `INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,assigned_agent_id)
     VALUES($1,$2,$3,'open','Can I see the menu?',NOW(),$4) RETURNING id`, [accountA, users.owner.id, contact.id, users.agent.id]);
  await db("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','Can I see the menu?')",
    [accountA, conversationId]);
});
test.afterAll(cleanUp);

test.beforeEach(async ({ page }) => {
  await page.route('**/api/media/object**', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ contentType: 'image/png', body: PHOTO }) : route.fulfill({ json: { data: {} } }));
  await login(page, fixtures().users.agent);
});

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });
const drafts = (page: Page) => page.getByRole('list', { name: 'Files to send' }).getByRole('listitem');
async function openChat(page: Page) {
  await page.goto(`/whatsapp/inbox?c=${conversationId}`);
  await expect(page.getByText('Can I see the menu?').last()).toBeVisible();
}
/** Drops or pastes files on the text box as the browser does. */
async function give(box: Locator, kind: 'drop' | 'paste', names: string[]) {
  await box.evaluate((el, { kind, names, bytes }) => {
    const data = new DataTransfer();
    for (const name of names) data.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }));
    el.dispatchEvent(kind === 'drop'
      ? new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })
      : new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, { kind, names, bytes: [...PHOTO] });
}

test('a private reply with a file is made in Settings and gives its file as a draft in a chat', async ({ page }) => {
  await page.goto('/settings?tab=quick-replies');
  await page.getByRole('button', { name: 'Add quick reply' }).click();
  const editor = page.getByRole('dialog', { name: 'Add quick reply' });
  await editor.getByRole('textbox', { name: 'Name' }).fill(`${NAME} menu`);
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await editor.getByRole('button', { name: 'Add file' }).click();
  await page.getByRole('button', { name: new RegExp(FILE) }).click();
  await expect(editor.getByRole('list', { name: 'Files' }).getByText(FILE)).toBeVisible();
  await editor.getByRole('radio', { name: 'Only me' }).click();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toBeHidden();
  const [saved] = await db('SELECT owner_user_id, content_text, jsonb_array_length(files) AS files FROM quick_replies WHERE account_id=$1 AND title=$2', [fixtures().accountA, `${NAME} menu`]);
  expect(saved).toEqual({ owner_user_id: fixtures().users.agent.id, content_text: null, files: 1 });

  await openChat(page);
  await composer(page).pressSequentially(`/${NAME.toLowerCase()}`);
  await page.getByRole('option', { name: new RegExp(`${NAME} menu.*Only me.*${FILE}`) }).click();
  await expect(drafts(page)).toHaveCount(1);
  await expect(drafts(page).getByText(FILE)).toBeVisible();
  await expect(composer(page)).toHaveValue('');

  // The same reply from the picker, by keyboard only.
  await page.getByRole('button', { name: `Remove ${FILE}` }).click();
  await page.getByRole('button', { name: 'Quick replies', exact: true }).click();
  await page.getByRole('combobox', { name: 'Search quick replies' }).fill(NAME);
  await expect(page.getByRole('option', { name: /Only me/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(drafts(page)).toHaveCount(1);
});

test('dropped files are drafts, one can be removed, and a pasted photo is added', async ({ page }) => {
  await openChat(page);
  await give(composer(page), 'drop', ['one.png', 'two.png', 'three.png']);
  await expect(drafts(page)).toHaveCount(3);
  await page.getByRole('button', { name: 'Remove two.png' }).click();
  await expect(drafts(page)).toHaveCount(2);
  await expect(page.getByText('two.png')).toHaveCount(0);
  await give(composer(page), 'paste', ['pasted.png']);
  await expect(drafts(page)).toHaveCount(3);
  await expect(drafts(page).last()).toContainText('pasted.png');
});

test('a starred template and one just sent are on top', async ({ page }) => {
  const [newest, mid, oldest] = TEMPLATES;
  const picker = page.getByRole('dialog', { name: 'Send template' });
  const mine = picker.locator('[data-template-row]').filter({ hasText: NAME.toLowerCase() });
  const openPicker = async () => {
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Template', exact: true }).click();
  };
  await openChat(page);
  await openPicker();
  await expect(mine.first()).toContainText(newest);
  const kept = page.waitForResponse((r) => r.url().includes('/api/whatsapp/templates/state') && r.request().method() === 'PUT');
  await picker.getByRole('button', { name: `Add ${oldest} to favourites` }).click();
  expect((await kept).status()).toBe(200);
  await expect(picker.getByRole('heading', { name: 'Favourites' })).toBeVisible();
  await expect(mine.first()).toContainText(oldest);

  await page.route('**/api/whatsapp/send', (route) => route.fulfill({ json: { success: true, message_id: crypto.randomUUID() } }));
  const used = page.waitForResponse((r) => r.url().includes('/api/whatsapp/templates/state') && r.request().method() === 'PUT');
  await mine.filter({ hasText: mid }).getByRole('button', { name: /Use$/ }).click();
  expect((await used).status()).toBe(200);
  await openPicker();
  await expect(picker.getByRole('heading', { name: 'Recently used' })).toBeVisible();
  await expect(mine).toHaveCount(3);
  for (const [i, name] of [oldest, mid, newest].entries()) await expect(mine.nth(i)).toContainText(name);
});
