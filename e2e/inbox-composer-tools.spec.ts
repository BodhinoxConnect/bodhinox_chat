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

test('an unclear send keeps the upload, a refused one deletes it, and a quote chosen meanwhile stays', async ({ page }) => {
  const deleted: string[] = [];
  page.on('request', (r) => { if (r.method() === 'DELETE' && r.url().includes('/api/media/object')) deleted.push(r.url() + (r.postData() ?? '')); });
  // In order: no answer at all, a gateway error without Meta's word, a definite refusal, and one held until the quote is chosen.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let sends = 0;
  await page.route('**/api/whatsapp/send', async (route) => {
    sends += 1;
    if (sends === 1) return route.abort();
    if (sends === 2) return route.fulfill({ status: 502, json: { error: 'x', code: 'meta_error' } });
    if (sends === 3) return route.fulfill({ status: 400, json: { error: 'x', code: 'bad_request' } });
    if (sends === 4) await held;
    return route.fulfill({ json: { success: true, message_id: crypto.randomUUID() } });
  });
  await openChat(page);
  const sendButton = page.getByRole('button', { name: 'Send', exact: true });
  await give(composer(page), 'drop', ['lost.png', 'unclear.png', 'refused.png']);
  await expect(drafts(page)).toHaveCount(3);
  await sendButton.click();
  await expect(page.getByText('Sending stopped at lost.png.')).toBeVisible();
  await expect(drafts(page)).toHaveCount(2);
  await sendButton.click();
  await expect(drafts(page)).toHaveCount(1);
  await sendButton.click();
  await expect(drafts(page)).toHaveCount(0);
  await expect.poll(() => deleted.length).toBe(1);
  expect(deleted[0]).toContain('refused');

  await give(composer(page), 'drop', ['four.png', 'five.png']);
  await expect(drafts(page)).toHaveCount(2);
  await sendButton.click();
  await expect.poll(() => sends).toBe(4);
  const question = page.getByText('Can I see the menu?').last();
  await question.hover();
  await page.getByRole('button', { name: 'Reply', exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Cancel reply' })).toBeVisible();
  release();
  await expect.poll(() => sends).toBe(5);
  await expect(drafts(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancel reply' })).toBeVisible();
});

test('a starred template and one just sent are on top', async ({ page }) => {
  const [newest, mid, oldest] = TEMPLATES;
  const picker = page.getByRole('dialog', { name: 'Send template' });
  const mine = picker.locator('[data-template-row]').filter({ hasText: NAME.toLowerCase() });
  const openPicker = async () => {
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Template', exact: true }).click();
  };
  // The first answer comes after the list has stopped waiting (2 seconds): the stars still show, and no row moves for them.
  await page.route('**/api/whatsapp/templates/state', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    await route.continue();
  }, { times: 1 });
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
  // On a slow machine this answer may be late too, and then the order comes with the next opening.
  await expect(async () => {
    if (await picker.isVisible()) await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
    await openPicker();
    await expect(picker.getByRole('heading', { name: 'Recently used' })).toBeVisible({ timeout: 5_000 });
  }).toPass();
  await expect(mine).toHaveCount(3);
  for (const [i, name] of [oldest, mid, newest].entries()) await expect(mine.nth(i)).toContainText(name);
});

/** A silent sound file of so many seconds. */
function silence(seconds: number) {
  const rate = 8000;
  const wav = Buffer.alloc(44 + rate * seconds, 128);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + rate * seconds, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(rate * seconds, 40);
  return wav;
}

/** Two chats with a voice note each, at these addresses. */
async function voiceChats(media: [string, string]) {
  const { accountA, users } = fixtures();
  const chats: { id: string; note: string }[] = [];
  for (const [i, address] of media.entries()) {
    const n = i + 1;
    const [contact] = await db<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
      [accountA, users.owner.id, `${NAME} voice ${n}`, `918${n}${String(Date.now()).slice(-8)}`]);
    const [chat] = await db<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,assigned_agent_id)
      VALUES($1,$2,$3,'open','voice',NOW(),$4) RETURNING id`, [accountA, users.owner.id, contact.id, users.agent.id]);
    const [note] = await db<{ id: string }>("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url) VALUES($1,$2,'customer','audio',$3) RETURNING id",
      [accountA, chat.id, `/api/whatsapp/media/${address}`]);
    chats.push({ id: chat.id, note: note.id });
  }
  return chats;
}
/** The player's sound is not part of the page: remember the one that was last asked to play. */
const rememberSound = (page: Page) => page.addInitScript(() => {
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { (window as unknown as { sound: HTMLMediaElement }).sound = this; return play.call(this); };
});

test('a voice note plays on in another chat with a bar, until it is closed or its message is hidden', async ({ page }) => {
  const { users } = fixtures();
  const chats = await voiceChats(['composertools-voice-1', 'composertools-voice-2']);
  let missing = false;
  await page.route('**/api/whatsapp/media/composertools-voice-**', (route) =>
    missing ? route.fulfill({ status: 404, json: { error: 'x' } }) : route.fulfill({ contentType: 'audio/wav', body: silence(60) }));
  await rememberSound(page);
  const sound = () => page.evaluate(() => {
    const { paused, currentTime, playbackRate, src } = (window as unknown as { sound: HTMLMediaElement }).sound;
    return { paused, moving: currentTime > 0, playbackRate, note: src.slice(-1) };
  });
  const note = (n: number) => page.locator(`[data-voice-note="${chats[n - 1].note}"]`);
  const bar = page.getByRole('region', { name: 'Voice note player' });
  const row = (n: number) => page.locator('[data-support-area="inbox.conversation-list"]').getByText(`${NAME} voice ${n}`).first();

  await page.goto(`/whatsapp/inbox?c=${chats[0].id}`);
  await expect(note(1).getByText('1:00')).toBeVisible();
  await expect(note(1).locator('audio[controls]')).toHaveCount(0);
  await note(1).getByRole('button', { name: 'Play voice note' }).click();
  await expect.poll(sound).toMatchObject({ paused: false, moving: true, note: '1' });
  await expect(bar).toHaveCount(0);

  // Another chat: it plays on, the bar is there, and using it leaves the focus in the reply being typed.
  await row(2).click();
  await expect(note(2)).toBeVisible();
  await expect(bar).toContainText(`${NAME} voice 1`);
  await expect.poll(sound).toMatchObject({ paused: false, note: '1' });
  await composer(page).fill('One moment');
  await bar.getByRole('button', { name: /^Speed: 1×/ }).click();
  await bar.getByRole('button', { name: 'Speed: 1.5×' }).click();
  await expect.poll(sound).toMatchObject({ playbackRate: 2 });
  await bar.getByRole('button', { name: 'Pause voice note' }).click();
  await expect.poll(sound).toMatchObject({ paused: true });
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue('One moment');

  // The name leads back to the message, where the bar is not needed.
  await bar.getByRole('button', { name: /Show in chat/ }).click();
  await expect(note(1).getByRole('button', { name: 'Play voice note' })).toBeVisible();
  await expect(bar).toHaveCount(0);

  // The next note takes over, at the remembered speed; closing the bar stops it.
  await row(2).click();
  await note(2).getByRole('button', { name: 'Play voice note' }).click();
  await expect.poll(sound).toMatchObject({ paused: false, note: '2', playbackRate: 2 });
  await expect(bar).toHaveCount(0);
  await row(1).click();
  // By keyboard: the focus goes back to where it was before the bar.
  await composer(page).focus();
  await bar.getByRole('button', { name: 'Close player' }).press('Enter');
  await expect(bar).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  expect((await sound()).paused).toBe(true);

  // Hidden by a colleague while it plays.
  await note(1).getByRole('button', { name: 'Play voice note' }).click();
  await row(2).click();
  await expect(bar).toBeVisible();
  await db('UPDATE messages SET hidden_at=NOW(), hidden_by=$2 WHERE id=$1', [chats[0].note, users.owner.id]);
  await expect(bar).toHaveCount(0);
  expect((await sound()).paused).toBe(true);

  // A file that is missing says so and can be tried again.
  missing = true;
  await note(2).getByRole('button', { name: 'Play voice note' }).click();
  await expect(note(2).getByText('This voice note couldn’t be played. Try again.')).toBeVisible();
  missing = false;
  await note(2).getByRole('button', { name: 'Try again' }).click();
  await expect.poll(sound).toMatchObject({ paused: false, note: '2' });
});

test('a voice note from the real route can be sought, goes on after an error, and stops when its chat is cleared or the session ends', async ({ page }) => {
  const { accountA, users } = fixtures();
  // Imported only now: the module reads ENCRYPTION_KEY when it loads, and testDatabase loaded the test env above.
  const { encrypt } = await import('../src/lib/whatsapp/encryption');
  const [number] = await db<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status)
    VALUES($1,$2,$3,$4,'connected') RETURNING id`, [accountA, users.owner.id, `composertools${Date.now()}`, encrypt('e2e-only-token')]);
  try {
    // Meta's side is scripts/e2e-whatsapp-code-stub.cjs; the app's own route is not answered in the browser.
    const chats = await voiceChats(['composertools-sound', 'composertools-sound']);
    const parts: number[] = [];
    page.on('response', (r) => { if (r.url().endsWith('/api/whatsapp/media/composertools-sound')) parts.push(r.status()); });
    await rememberSound(page);
    const sound = () => page.evaluate(() => {
      const { paused, currentTime } = (window as unknown as { sound: HTMLMediaElement }).sound;
      return { paused, time: currentTime };
    });
    const note = (n: number) => page.locator(`[data-voice-note="${chats[n - 1].note}"]`);
    const bar = page.getByRole('region', { name: 'Voice note player' });
    const openRow = (n: number) => page.locator('[data-support-area="inbox.conversation-list"]').getByText(`${NAME} voice ${n}`).first().click();

    await page.goto(`/whatsapp/inbox?c=${chats[0].id}`);
    await expect(note(1).getByText('10:00')).toBeVisible();
    await note(1).getByRole('button', { name: 'Play voice note' }).click();
    await expect.poll(sound).toMatchObject({ paused: false });
    await note(1).getByRole('slider', { name: 'Position in the voice note' }).fill('480');
    await expect.poll(async () => (await sound()).time).toBeGreaterThan(480);
    await expect.poll(async () => (await sound()).time).toBeLessThan(560);
    expect(new Set(parts)).toEqual(new Set([206]));

    // The file breaks off: another try reads it again and goes on at the same place.
    await page.evaluate(() => (window as unknown as { sound: HTMLMediaElement }).sound.dispatchEvent(new Event('error')));
    await note(1).getByRole('button', { name: 'Try again' }).click();
    await expect.poll(async () => { const { paused, time } = await sound(); return !paused && time > 480; }).toBe(true);
    expect((await sound()).time).toBeLessThan(590);

    // The chat is cleared while another one is open: what the worker leaves is one event without a message id.
    await openRow(2);
    await expect(bar).toBeVisible();
    await db(`WITH gone AS (DELETE FROM messages WHERE conversation_id=$2::uuid)
      INSERT INTO outbox_events(account_id,event_type,payload) VALUES($1::uuid,'messages.DELETE',
        jsonb_build_object('table','messages','eventType','DELETE','new',NULL,'old',jsonb_build_object('conversation_id',$2::text,'account_id',$1::text)))`, [accountA, chats[0].id]);
    await expect(bar).toHaveCount(0);
    expect((await sound()).paused).toBe(true);

    // The session is revoked: live updates end for good, and so does the sound.
    await note(2).getByRole('button', { name: 'Play voice note' }).click();
    await expect.poll(sound).toMatchObject({ paused: false });
    await db('UPDATE auth_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [users.agent.id]);
    await expect.poll(sound, { timeout: 60_000 }).toMatchObject({ paused: true });
  } finally {
    await db('DELETE FROM whatsapp_config WHERE id=$1', [number.id]);
  }
});
