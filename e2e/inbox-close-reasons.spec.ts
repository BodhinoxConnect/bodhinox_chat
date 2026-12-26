import { expect, test, type Page } from '@playwright/test';
import type pg from 'pg';
import en from '../messages/en.json';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';
import { confirmInApp } from './ui';

// A04 (229): the window that asks why a chat is closed. INBOX_CLOSE_TOOLS_ENABLED is set in scripts/e2e-server.cjs. A
// compulsory reason would stop other specs closing chats, so mode and reasons are taken back before and after each test.
const t = en.Inbox.closeReason;
const thread = en.Inbox.messageThread;
const list = en.Inbox.conversationList;
type Mode = 'off' | 'ask' | 'compulsory';

async function withDb<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = await testDatabase();
  try { return await run(db); } finally { await db.end(); }
}
const setMode = (mode: Mode) => withDb((db) => db.query(
  'INSERT INTO workspace_inbox_settings(account_id,close_reason_mode) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET close_reason_mode=EXCLUDED.close_reason_mode',
  [fixtures().accountA, mode]));
const setShortcuts = (on: boolean) => withDb((db) => db.query(
  `INSERT INTO member_preferences(account_id,user_id,inbox_layout) VALUES($1,$2,$3)
   ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_layout = EXCLUDED.inbox_layout`,
  [fixtures().accountA, fixtures().users.agent.id, on ? JSON.stringify({ shortcuts: true }) : null]));
const clear = async () => {
  await setMode('off');
  await setShortcuts(false);
  await withDb(async (db) => {
    await db.query("DELETE FROM conversations USING contacts c WHERE conversations.contact_id=c.id AND c.account_id=$1 AND c.phone LIKE '9176%'", [fixtures().accountA]);
    await db.query('DELETE FROM conversation_close_reasons WHERE account_id=$1', [fixtures().accountA]);
  });
};
const setUp = async (mode: Mode, names = ['Sold', 'No answer', 'Wrong number']) => {
  const ids = await withDb(async (db) => {
    const out: string[] = [];
    for (const [i, name] of names.entries())
      out.push((await db.query('INSERT INTO conversation_close_reasons(account_id,name,position) VALUES($1,$2,$3) RETURNING id', [fixtures().accountA, name, i])).rows[0].id);
    return out;
  });
  await setMode(mode);
  return ids;
};
const archive = (id: string) => withDb((db) => db.query('UPDATE conversation_close_reasons SET archived_at=now() WHERE id=$1', [id]));
const seed = (names: string[], retry: number) => withDb(async (db) => {
  const { accountA, users, runId } = fixtures();
  const ids: string[] = [];
  for (const name of names) {
    const phone = `9176${retry}${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
    const { rows: [contact] } = await db.query('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountA, users.owner.id, `${name} ${runId}`, phone]);
    const { rows: [chat] } = await db.query(
      "INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','hello',now()) RETURNING id", [accountA, users.owner.id, contact.id]);
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hello')", [accountA, chat.id]);
    ids.push(chat.id);
  }
  return ids;
});
const stored = (id: string) => withDb(async (db) => (await db.query('SELECT status, close_reason_id FROM conversations WHERE id=$1', [id])).rows[0]);
const row = (page: Page, id: string) => page.locator(`button[data-conversation-id="${id}"]`);
const ask = (page: Page) => page.locator('[data-close-reason-window]');
const pickReason = (page: Page, id: string) => ask(page).locator(`[data-close-reason="${id}"]`);
const resolveButton = (page: Page, name = thread.resolve) => page.locator('[data-thread-channel]').getByRole('button', { name, exact: true });
const letGo = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
/** Opens the inbox and waits until it knows how chats are closed here. */
const openInbox = async (page: Page, chat?: string) => {
  const known = page.waitForResponse((r) => r.url().endsWith('/api/inbox/close-reasons'), { timeout: 90_000 });
  await page.goto(`/whatsapp/inbox${chat ? `?c=${chat}` : ''}`);
  await known;
  if (chat) await expect(resolveButton(page)).toBeVisible({ timeout: 60_000 });
};
const rowClose = async (page: Page, id: string) => {
  await row(page, id).click({ button: 'right' });
  await page.getByRole('menuitem', { name: en.Inbox.rowMenu.close, exact: true }).click();
};
/** Every try to close a chat: what was sent, and the plain saves that must not happen. Read in the page, because the browser does not report the body of a Request object. */
const watchCloses = async (page: Page) => {
  await page.addInitScript(() => {
    const sent: unknown[] = [];
    Object.assign(window, { closesSent: sent });
    const send = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method !== 'GET') {
        const text = await request.clone().text();
        if (/\/conversations\/[^/]+\/resolve$/.test(request.url)) sent.push(text ? JSON.parse(text) : null);
        else if (/"status":"closed"/.test(text)) sent.push('plain save');
      }
      return send(request);
    };
  });
  return () => page.evaluate(() => (window as unknown as { closesSent: unknown[] }).closesSent);
};

test.describe('closing with a reason', () => {
  test.use({ actionTimeout: 60_000, viewport: { width: 1600, height: 900 } });
  test.beforeEach(clear);
  test.afterEach(clear);

  test('the button and the E key, with the keyboard only; the history shows the reason', async ({ page }, info) => {
    test.slow();
    const [sold, noAnswer, wrong] = await setUp('ask');
    await setShortcuts(true);
    const [chat] = await seed(['Keyboard'], info.retry);
    await login(page, fixtures().users.agent);
    const sent = await watchCloses(page);
    await openInbox(page, chat);

    await resolveButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(ask(page).getByRole('heading', { name: t.title })).toBeVisible();
    await expect(ask(page)).toContainText('Keyboard');
    // The workspace's order, one Tab stop, and the arrows stop at the ends.
    await expect(ask(page).locator('[data-close-reason]')).toHaveText(['Sold', 'No answer', 'Wrong number']);
    await expect(pickReason(page, sold)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(pickReason(page, sold)).toBeFocused();
    await page.keyboard.press('End');
    await expect(pickReason(page, wrong)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(ask(page).locator('[data-close-reason-cancel]')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(pickReason(page, wrong)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(ask(page)).toHaveCount(0);
    await expect(resolveButton(page)).toBeFocused();
    expect(await sent()).toEqual([]);
    expect((await stored(chat)).status).toBe('open');

    await page.keyboard.press('Enter');
    await expect(pickReason(page, sold)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(resolveButton(page, thread.reopen)).toBeFocused();
    await expect(ask(page)).toHaveCount(0);
    expect(await sent()).toEqual([{ close_reason_id: noAnswer }]);
    expect(await stored(chat)).toEqual({ status: 'closed', close_reason_id: noAnswer });
    const history = page.locator('[data-support-area="inbox.contact-sidebar.handling-history"]');
    await history.locator('summary').click();
    await expect(history.locator('[data-handling="resolved"] [data-close-reason-shown]')).toHaveText('Reason: No answer');

    // E opens the chat again without asking, then asks. While the window is open E is only a letter: nothing is kept for later.
    await letGo(page);
    await page.keyboard.press('e');
    await expect.poll(async () => (await stored(chat)).status).toBe('open');
    await expect(resolveButton(page)).toBeEnabled();
    await page.keyboard.press('e');
    await expect(pickReason(page, sold)).toBeFocused();
    await page.keyboard.press('e');
    await page.keyboard.press('e');
    await page.waitForTimeout(500);
    expect((await stored(chat)).status).toBe('open');
    await page.keyboard.press('Enter');
    await expect(ask(page)).toHaveCount(0);
    await expect.poll(() => stored(chat)).toEqual({ status: 'closed', close_reason_id: sold });
    await page.waitForTimeout(1000);
    expect((await stored(chat)).status).toBe('closed');
    expect(await sent()).toEqual([{ close_reason_id: noAnswer }, { close_reason_id: sold }]);
    // The reasons were read again only after a window, never while closing.
    await expect(history.locator('[data-close-reason-shown]').first()).toHaveText('Reason: Sold');
  });

  test('a row\'s menu asks too and can be skipped', async ({ page }, info) => {
    test.slow();
    const [sold] = await setUp('ask');
    const [chat, other] = await seed(['Row menu', 'Open one'], info.retry);
    await login(page, fixtures().users.agent);
    const sent = await watchCloses(page);
    await openInbox(page, other);
    await rowClose(page, chat);
    await expect(ask(page)).toContainText('Row menu');
    await ask(page).locator('[data-close-reason-cancel]').click();
    await expect(ask(page)).toHaveCount(0);
    await expect(row(page, chat)).toBeFocused();
    expect(await sent()).toEqual([]);

    // A slow save marks the chat it was for, not the open one.
    await page.route(`**/api/conversations/${chat}/resolve`, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await rowClose(page, chat);
    await ask(page).locator('[data-close-reason-skip]').click();
    await page.keyboard.press('Escape');
    await expect(ask(page)).toBeVisible();
    await expect(ask(page)).toHaveCount(0);
    expect(await stored(chat)).toEqual({ status: 'closed', close_reason_id: null });
    expect((await stored(other)).status).toBe('open');
    await expect(resolveButton(page)).toBeVisible();
    expect(await sent()).toEqual([null]);

    // Saving fails: the window stays with the choice, and a second try works.
    await page.route(`**/api/conversations/${other}/resolve`, (route) => route.fulfill({ status: 500, json: {} }), { times: 1 });
    await resolveButton(page).click();
    await pickReason(page, sold).click();
    await expect(page.getByText(thread.resolveFailed)).toBeVisible();
    await expect(pickReason(page, sold)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(ask(page)).toHaveCount(0);
    expect(await stored(other)).toEqual({ status: 'closed', close_reason_id: sold });
  });

  test('several chats get one reason; made required meanwhile, the list is read again and the window opens', async ({ page }, info) => {
    test.slow();
    const [sold, noAnswer] = await setUp('ask');
    const chats = await seed(['Many one', 'Many two', 'Many three'], info.retry);
    await login(page, fixtures().users.agent);
    // Ticks are for one search: they start again when its answer changes the list.
    const search = async (text: string, chat: string) => {
      const found = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().includes('/api/inbox/conversations?') && r.url().includes(text));
      await page.locator('[data-list-search]').first().fill(text);
      await found;
      await expect(row(page, chat)).toBeVisible();
    };
    await openInbox(page);
    await search('Many', chats[0]);
    const tick = async (ids: string[]) => {
      await page.locator('[data-select-mode]').click();
      for (const id of ids) await row(page, id).click();
      await page.locator('[data-bulk-resolve]').click();
    };
    await tick(chats.slice(0, 2));
    // The window can be cancelled, so there is no second question before it.
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(ask(page).getByRole('heading', { name: t.titleMany })).toBeVisible();
    await expect(ask(page)).toContainText('2 chats');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-bulk-resolve]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(pickReason(page, sold)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.getByText('2 conversations updated')).toBeVisible();
    for (const id of chats.slice(0, 2)) expect(await stored(id)).toEqual({ status: 'closed', close_reason_id: noAnswer });
    await expect(ask(page)).toHaveCount(0);

    // Known as "off" here, required on the server by now.
    await setMode('off');
    await openInbox(page);
    await search('Many', chats[2]);
    await setMode('compulsory');
    await tick([chats[2]]);
    const reloaded = page.waitForResponse((r) => r.request().method() === 'GET' && /\/api\/inbox\/conversations\?/.test(r.url()));
    await confirmInApp(page, list.bulkResolve);
    await reloaded;
    await expect(ask(page).locator('[data-close-reason-note]')).toHaveText(t.required);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(ask(page).locator('[data-close-reason-skip]')).toHaveCount(0);
    expect((await stored(chats[2])).status).toBe('open');
    await expect(pickReason(page, sold)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => stored(chats[2])).toEqual({ status: 'closed', close_reason_id: sold });
  });

  test('required: only a reason or cancel; an archived reason keeps the window open; blocking needs none', async ({ page }, info) => {
    test.slow();
    const [sold, noAnswer, wrong] = await setUp('compulsory');
    const [chat, blocked] = await seed(['Required', 'Blocked'], info.retry);
    await login(page, fixtures().users.agent);
    await openInbox(page, chat);
    await resolveButton(page).click();
    await expect(pickReason(page, sold)).toBeVisible();
    await expect(ask(page).locator('[data-close-reason-skip]')).toHaveCount(0);
    await ask(page).locator('[data-close-reason-cancel]').click();
    await expect(ask(page)).toHaveCount(0);
    expect((await stored(chat)).status).toBe('open');
    await expect(resolveButton(page)).toBeEnabled();

    await resolveButton(page).click();
    await expect(pickReason(page, noAnswer)).toBeVisible();
    await archive(noAnswer);
    await pickReason(page, noAnswer).click();
    await expect(ask(page).locator('[data-close-reason-note]')).toHaveText(t.archived);
    await expect(ask(page).locator('[data-close-reason]')).toHaveText(['Sold', 'Wrong number']);
    await expect(pickReason(page, sold)).toBeFocused();
    expect((await stored(chat)).status).toBe('open');
    await pickReason(page, wrong).click();
    await expect(ask(page)).toHaveCount(0);
    expect(await stored(chat)).toEqual({ status: 'closed', close_reason_id: wrong });

    await row(page, blocked).click();
    await expect(page.locator('[data-support-area="inbox.contact-sidebar"], [data-thread-channel]').first()).toBeVisible();
    await page.locator('[data-thread-more]').click();
    await page.getByRole('menuitem', { name: thread.blockContact }).click();
    await confirmInApp(page, thread.blockConfirm);
    await expect.poll(async () => (await stored(blocked)).status).toBe('closed');
    await expect(ask(page)).toHaveCount(0);
  });

  test('reasons that cannot be loaded: say so, try again, and close without one while it is only asked', async ({ page }, info) => {
    test.slow();
    const [sold] = await setUp('ask');
    const [chat, other] = await seed(['No reasons', 'Next chat'], info.retry);
    await login(page, fixtures().users.agent);
    let works = false;
    await page.route('**/api/inbox/close-reasons', (route) => (works ? route.continue() : route.fulfill({ status: 500, json: {} })));
    await openInbox(page, chat);
    await resolveButton(page).click();
    await expect(ask(page).locator('[data-close-reason-failed]')).toHaveText(en.inboxSettings.closeReasons.loadFailed);
    await ask(page).locator('[data-close-reason-skip]').click();
    await expect(ask(page)).toHaveCount(0);
    expect(await stored(chat)).toEqual({ status: 'closed', close_reason_id: null });

    await row(page, other).click();
    await resolveButton(page).click();
    await expect(ask(page).locator('[data-close-reason-retry]')).toBeVisible();
    works = true;
    await ask(page).locator('[data-close-reason-retry]').click();
    await expect(pickReason(page, sold)).toBeFocused();
    // Another chat opens under the window: it goes, and nothing is closed.
    await page.evaluate((id) => document.querySelector<HTMLElement>(`button[data-conversation-id="${id}"]`)!.click(), chat);
    await expect(ask(page)).toHaveCount(0);
    expect((await stored(other)).status).toBe('open');
  });

  test('cancelled while the reasons are read again, the window stays away and the chat can still be closed', async ({ page }, info) => {
    test.slow();
    const [sold, noAnswer] = await setUp('compulsory');
    const [chat] = await seed(['Cancelled'], info.retry);
    await login(page, fixtures().users.agent);
    await openInbox(page, chat);
    await resolveButton(page).click();
    await expect(pickReason(page, noAnswer)).toBeVisible();
    await archive(noAnswer);
    let go = () => {};
    const wait = new Promise<void>((resolve) => { go = resolve; });
    await page.route('**/api/inbox/close-reasons', async (route) => { await wait; await route.continue(); });
    await pickReason(page, noAnswer).click();
    await expect(ask(page).locator('[aria-busy="true"]')).toBeVisible();
    await expect(pickReason(page, noAnswer).locator('svg')).toHaveCount(0);
    await ask(page).locator('[data-close-reason-cancel]').click();
    await expect(ask(page)).toHaveCount(0);
    const read = page.waitForResponse((r) => r.url().endsWith('/api/inbox/close-reasons'));
    go();
    await read;
    await page.waitForTimeout(700);
    await expect(ask(page)).toHaveCount(0);
    await expect(resolveButton(page)).toBeEnabled();
    await resolveButton(page).click();
    await expect(ask(page).locator('[data-close-reason]')).toHaveText(['Sold', 'Wrong number']);
    await expect(ask(page).locator('[data-close-reason-note]')).toHaveCount(0);
    await pickReason(page, sold).click();
    await expect.poll(() => stored(chat)).toEqual({ status: 'closed', close_reason_id: sold });
  });

  test('a slow refusal for one chat opens no window over another', async ({ page }, info) => {
    test.slow();
    const [sold] = await setUp('off');
    const [chat, other] = await seed(['Slow one', 'Now open'], info.retry);
    await login(page, fixtures().users.agent);
    await openInbox(page, chat);
    await setMode('compulsory');
    let go = () => {};
    const wait = new Promise<void>((resolve) => { go = resolve; });
    await page.route(`**/api/conversations/${chat}/resolve`, async (route) => { await wait; await route.continue(); });
    const asked = page.waitForRequest((r) => r.url().endsWith(`/conversations/${chat}/resolve`));
    await resolveButton(page).click();
    await asked;
    await row(page, other).click();
    await expect(page.locator('[data-thread-channel]')).toContainText('Now open');
    const refused = page.waitForResponse((r) => r.url().endsWith(`/conversations/${chat}/resolve`));
    go();
    expect((await refused).status()).toBe(409);
    await page.waitForTimeout(1000);
    await expect(ask(page)).toHaveCount(0);
    expect((await stored(chat)).status).toBe('open');
    // The first chat is not stuck: opened again, it asks.
    await row(page, chat).click();
    await expect(page.locator('[data-thread-channel]')).toContainText('Slow one');
    await resolveButton(page).click();
    await expect(pickReason(page, sold)).toBeVisible();
    await expect(ask(page)).toContainText('Slow one');
  });

  test('closed before the inbox knows that a reason is required: the refused save opens the window', async ({ page }, info) => {
    test.slow();
    const [sold] = await setUp('compulsory');
    const [chat, other] = await seed(['Early', 'Early row'], info.retry);
    // As long as the first list has not answered, the inbox knows of no feature.
    await page.route('**/api/inbox/conversations?*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      delete body.features;
      await route.fulfill({ response, json: body });
    });
    await login(page, fixtures().users.agent);
    const sent = await watchCloses(page);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    await expect(resolveButton(page)).toBeVisible({ timeout: 90_000 });
    await resolveButton(page).click();
    await expect(ask(page).locator('[data-close-reason-note]')).toHaveText(t.required);
    await pickReason(page, sold).click();
    await expect.poll(() => stored(chat)).toEqual({ status: 'closed', close_reason_id: sold });
    await expect(ask(page)).toHaveCount(0);
    await rowClose(page, other);
    await expect(ask(page)).toContainText('Early row');
    await pickReason(page, sold).click();
    await expect.poll(() => stored(other)).toEqual({ status: 'closed', close_reason_id: sold });
    expect(await sent()).toEqual(['plain save', { close_reason_id: sold }, 'plain save', { close_reason_id: sold }]);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('Enter held down on Resolve opens the window and chooses nothing', async ({ page }, info) => {
    test.slow();
    const [sold] = await setUp('ask');
    const [chat] = await seed(['Held key'], info.retry);
    await login(page, fixtures().users.agent);
    const sent = await watchCloses(page);
    await openInbox(page, chat);
    await resolveButton(page).focus();
    await page.keyboard.down('Enter');
    await expect(pickReason(page, sold)).toBeFocused();
    for (let i = 0; i < 5; i += 1) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.waitForTimeout(700);
    await expect(pickReason(page, sold)).toBeFocused();
    expect(await sent()).toEqual([]);
    await page.keyboard.press('Enter');
    await expect.poll(() => stored(chat)).toEqual({ status: 'closed', close_reason_id: sold });
  });

  test('mode off closes at once as today, without another request; a viewer has nothing to close', async ({ page, browser }, info) => {
    test.slow();
    await setUp('off');
    const [chat, other] = await seed(['Plain one', 'Plain two'], info.retry);
    await login(page, fixtures().users.agent);
    const sent = await watchCloses(page);
    await openInbox(page, chat);
    let reads = 0;
    page.on('request', (request) => { if (request.url().endsWith('/api/inbox/close-reasons')) reads += 1; });
    await resolveButton(page).click();
    await expect(resolveButton(page, thread.reopen)).toBeVisible();
    await rowClose(page, other);
    await expect.poll(async () => (await stored(other)).status).toBe('closed');
    expect((await stored(chat)).status).toBe('closed');
    await expect(ask(page)).toHaveCount(0);
    expect(await sent()).toEqual([null, null]);
    expect(reads).toBe(0);

    await setMode('compulsory');
    const viewer = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage();
    viewer.on('request', (request) => { if (request.url().endsWith('/api/inbox/close-reasons')) reads += 1; });
    await login(viewer, fixtures().users.viewer);
    const [third] = await seed(['Watched'], info.retry);
    await viewer.goto(`/whatsapp/inbox?c=${third}`);
    await expect(viewer.locator('[data-thread-channel]')).toBeVisible({ timeout: 90_000 });
    await expect(resolveButton(viewer)).toHaveCount(0);
    await row(viewer, third).click({ button: 'right' });
    await expect(viewer.getByRole('menuitem', { name: en.Inbox.rowMenu.pin })).toBeVisible();
    await expect(viewer.getByRole('menuitem', { name: en.Inbox.rowMenu.close, exact: true })).toHaveCount(0);
    expect(reads).toBe(0);
    await viewer.context().close();
  });

  test('without the feature nothing is asked and the reasons are never read', async ({ page }, info) => {
    test.slow();
    await setUp('ask');
    const [chat] = await seed(['Switch off'], info.retry);
    await page.route('**/api/inbox/conversations?*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (body.features) {
        delete body.features.close_reasons;
        delete body.features.inbox_rules;
      }
      await route.fulfill({ response, json: body });
    });
    let reads = 0;
    page.on('request', (request) => { if (request.url().endsWith('/api/inbox/close-reasons')) reads += 1; });
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    await expect(resolveButton(page)).toBeVisible({ timeout: 90_000 });
    await resolveButton(page).click();
    await expect(resolveButton(page, thread.reopen)).toBeVisible();
    await expect.poll(async () => (await stored(chat)).status).toBe('closed');
    expect(reads).toBe(0);
    await expect(ask(page)).toHaveCount(0);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('an admin makes a new label a topic from the side rail; an agent is not offered it', async ({ page, browser }) => {
    test.slow();
    const name = `A04 rail ${fixtures().runId}`;
    const remove = () => withDb((db) => db.query("DELETE FROM conversation_labels WHERE account_id=$1 AND name LIKE 'A04 rail%'", [fixtures().accountA]));
    const newLabel = async (on: Page) => {
      await on.goto('/whatsapp/inbox');
      await on.getByRole('button', { name: en.Inbox.labels.add, exact: true }).first().click({ timeout: 90_000 });
      await expect(on.locator('[data-rail-create-name]')).toBeFocused();
    };
    await remove();
    try {
      await login(page, fixtures().users.admin);
      await newLabel(page);
      await page.keyboard.type(name);
      await page.getByRole('switch', { name: en.Inbox.labels.topicNew }).click();
      await page.locator('[data-rail-create-submit]').click();
      await expect(page.locator('[data-rail-create-name]')).toHaveCount(0);
      expect(await withDb(async (db) => (await db.query('SELECT is_topic FROM conversation_labels WHERE account_id=$1 AND name=$2', [fixtures().accountA, name])).rows)).toEqual([{ is_topic: true }]);
      const agent = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage();
      await login(agent, fixtures().users.agent);
      await newLabel(agent);
      await expect(agent.getByRole('switch', { name: en.Inbox.labels.topicNew })).toHaveCount(0);
      await agent.context().close();
    } finally {
      await remove();
    }
  });
});
