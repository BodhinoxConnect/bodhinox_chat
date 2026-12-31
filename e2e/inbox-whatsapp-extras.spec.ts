import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// A02 (244, 226, 209): contact cards, stickers, "played" and the customer's "typing" (the switches come from
// scripts/e2e-server.cjs). Every send and every typing call is answered in the browser, so WhatsApp is never contacted, and
// so is the file storage, which does not run here. The rows are this spec's own.

const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const NAME = 'Extrascard';
const t = en.Inbox.extras;
let conversationId = '', friendId = '', friendPhone = '';

async function db<T extends object>(sql: string, values: unknown[]) {
  const client = await testDatabase();
  try {
    return (await client.query<T>(sql, values)).rows;
  } finally {
    await client.end();
  }
}
const cleanUp = () => db('DELETE FROM contacts WHERE account_id=$1 AND name LIKE $2', [fixtures().accountA, `${NAME}%`]);

test.beforeAll(async () => {
  await cleanUp();
  const { accountA, users } = fixtures();
  const tail = String(Date.now()).slice(-8);
  friendPhone = `9187${tail}`;
  const contact = async (name: string, phone: string) =>
    (await db<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountA, users.owner.id, name, phone]))[0].id;
  const customer = await contact(`${NAME} customer`, `9186${tail}`);
  friendId = await contact(`${NAME} friend`, friendPhone);
  [{ id: conversationId }] = await db<{ id: string }>(
    `INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,assigned_agent_id)
     VALUES($1,$2,$3,'open','Who can help me?',NOW(),$4) RETURNING id`, [accountA, users.owner.id, customer, users.agent.id]);
  const add = (sender: string, type: string, more: { text?: string; url?: string; mime?: string; payload?: object; played?: boolean }) => db(
    `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,media_type,interactive_payload,status,played_at,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'read',CASE WHEN $9 THEN NOW() END,clock_timestamp())`,
    [accountA, conversationId, sender, type, more.text ?? null, more.url ?? null, more.mime ?? null, more.payload ?? null, more.played ?? false]);
  await add('customer', 'interactive', { text: 'Received Ravi', payload: { contacts: [{ name: 'Received Ravi', company: 'Garage', phones: [{ phone: '+91 90000 11111' }], emails: ['ravi@example.test'] }] } });
  await add('customer', 'image', { url: '/api/media/object?bucket=chat-media&key=s.webp', mime: 'image/webp' });
  await add('agent', 'audio', { url: '/api/media/object?bucket=chat-media&key=v.ogg', played: true });
  await add('customer', 'text', { text: 'Who can help me?' });
});
test.afterAll(cleanUp);

const attach = (page: Page) => page.getByRole('button', { name: 'Attach media' });
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });
/** Opens the chat; returns what the browser sent and how often it said that a reply is being written. */
async function openChat(page: Page) {
  const seen = { sends: [] as Record<string, unknown>[], typing: 0 };
  await page.route('**/api/media/object**', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ contentType: 'image/png', body: PICTURE }) : route.fulfill({ json: { data: {} } }));
  await page.route('**/api/whatsapp/send', (route) => {
    seen.sends.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true, message_id: crypto.randomUUID() } });
  });
  await page.route('**/api/conversations/*/typing', (route) => {
    seen.typing += 1;
    return route.fulfill({ status: 204 });
  });
  await login(page, fixtures().users.agent);
  await page.goto(`/whatsapp/inbox?c=${conversationId}`);
  await expect(page.getByText('Who can help me?').last()).toBeVisible({ timeout: 90_000 });
  return seen;
}

test('contact cards, a sticker, "played" and typing', async ({ page }) => {
  test.slow();
  const seen = await openChat(page);

  // Received: the card as a card, the sticker without a bubble, and the played mark on our voice message.
  const received = page.locator('[data-contact-cards]').filter({ hasText: 'Received Ravi' });
  for (const text of ['Garage', '+91 90000 11111', 'ravi@example.test']) await expect(received.getByText(text)).toBeVisible();
  await expect(received.getByRole('button', { name: 'Copy +91 90000 11111' })).toBeVisible();
  await expect(received.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('img', { name: t.sticker, exact: true })).toBeVisible();
  await expect(page.locator('[data-message-played]')).toHaveCount(1);
  await expect(page.getByRole('img', { name: en.Inbox.bubble.info.played })).toBeVisible();

  // A saved contact and a typed card, by keyboard where it matters: Enter in the search sends nothing.
  await attach(page).click();
  await page.getByRole('menuitem', { name: t.contactCard }).click();
  const dialog = page.getByRole('dialog', { name: t.title });
  const search = dialog.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill(`${NAME} friend`);
  const friend = dialog.getByRole('button', { name: new RegExp(`^.*${NAME} friend`) });
  await expect(friend).toHaveCount(1);
  await search.press('Enter');
  await expect(dialog).toBeVisible();
  await friend.focus();
  await page.keyboard.press('Space');
  await expect(dialog.getByRole('button', { name: `${NAME} friend`, pressed: true })).toHaveCount(1);
  await dialog.getByRole('button', { name: t.typeCard }).click();
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeFocused();
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Typed Tara');
  await dialog.getByRole('textbox', { name: 'Phone number' }).fill('98765 43210');
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText(t.phoneError);
  await expect(dialog.getByRole('textbox', { name: 'Phone number' })).toBeFocused();
  await dialog.getByRole('textbox', { name: 'Phone number' }).fill('+91 98765 43210');
  // Twice, as fast as the browser takes it: the cards still go once (the sticker below is the second send).
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect.poll(() => seen.sends.length).toBe(1);
  expect(seen.sends[0]).toMatchObject({ conversation_id: conversationId, message_type: 'contacts', contacts: [{ contact_id: friendId }, { name: 'Typed Tara', phone: '+91 98765 43210' }] });
  const sent = page.locator('[data-contact-cards]').filter({ hasText: 'Typed Tara' });
  await expect(sent.getByText(`${NAME} friend`)).toBeVisible();
  await expect(sent.getByText(`+${friendPhone}`)).toBeVisible();

  // A picture becomes a WebP sticker in the browser; it waits as a draft and goes with Send.
  const upload = page.waitForRequest((r) => r.url().includes('/api/media/object') && r.method() !== 'GET');
  await attach(page).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: t.sticker }).click();
  await (await chooser).setFiles({ name: 'cat.png', mimeType: 'image/png', buffer: PICTURE });
  await upload;
  await expect(page.getByRole('button', { name: 'Remove cat.webp' })).toBeVisible();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => seen.sends.length).toBe(2);
  expect(seen.sends[1]).toMatchObject({ message_type: 'sticker', media_url: expect.stringContaining('.webp') });
  await expect(page.getByRole('img', { name: t.sticker, exact: true })).toHaveCount(2);

  // One typing call for the reply, none for a note.
  expect(seen.typing).toBe(0);
  await page.getByRole('radio', { name: 'Note' }).click();
  await page.getByRole('textbox', { name: 'Internal note' }).pressSequentially('For us');
  expect(seen.typing).toBe(0);
  await page.getByRole('radio', { name: 'Reply' }).click();
  await composer(page).pressSequentially('Hello there');
  await expect.poll(() => seen.typing).toBe(1);
});

test('a refused card says why in plain words', async ({ page }) => {
  await openChat(page);
  await page.unroute('**/api/whatsapp/send');
  await page.route('**/api/whatsapp/send', (route) => route.fulfill({ status: 404, json: { error: 'Contact not found', code: 'contact_not_found' } }));
  await attach(page).click();
  await page.getByRole('menuitem', { name: t.contactCard }).click();
  const dialog = page.getByRole('dialog', { name: t.title });
  await dialog.getByRole('searchbox').fill(`${NAME} friend`);
  await dialog.getByRole('button', { name: new RegExp(`${NAME} friend`) }).click();
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText(new RegExp(t.refused.contact_not_found)).first()).toBeVisible();
});

test('with the switches off nothing of it shows and nothing is asked', async ({ page }) => {
  await page.route('**/api/account/channels', async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    delete state.whatsappExtras;
    delete state.customerTyping;
    return route.fulfill({ response, json: state });
  });
  const seen = await openChat(page);
  await expect(page.locator('[data-message-played]')).toHaveCount(0);
  await expect(page.getByRole('img', { name: t.sticker, exact: true })).toHaveCount(0);
  await attach(page).click();
  await expect(page.getByRole('menuitem', { name: 'Location' })).toBeVisible();
  for (const name of [t.contactCard, t.sticker]) await expect(page.getByRole('menuitem', { name })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await composer(page).pressSequentially('Hello there');
  await expect(composer(page)).toHaveValue('Hello there');
  expect(seen.typing).toBe(0);
});
