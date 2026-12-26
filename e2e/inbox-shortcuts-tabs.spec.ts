import { expect, test, type Page } from '@playwright/test';
import type pg from 'pg';
import en from '../messages/en.json';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// A03 (205): keyboard shortcuts, chat tabs and the preview. INBOX_FIND_TOOLS_ENABLED is set in scripts/e2e-server.cjs.
// Nothing reaches Meta: the send route is answered here.
const t = en.FindTools;
const wide = { width: 1600, height: 900 };

async function withDb<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = await testDatabase();
  try { return await run(db); } finally { await db.end(); }
}
const setShortcuts = (on: boolean) => withDb((db) => db.query(
  `INSERT INTO member_preferences(account_id,user_id,inbox_layout) VALUES($1,$2,$3)
   ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_layout = EXCLUDED.inbox_layout`,
  [fixtures().accountA, fixtures().users.agent.id, on ? JSON.stringify({ shortcuts: true }) : null]));
const seedChats = (names: string[], retry: number, { hoursAgo = 0, unread = 0 } = {}) => withDb(async (db) => {
  const { accountA, users, runId } = fixtures();
  const ids: string[] = [];
  for (const name of names) {
    const phone = `9173${retry}${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
    const { rows: [contact] } = await db.query('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountA, users.owner.id, `${name} ${runId}`, phone]);
    const { rows: [chat] } = await db.query(
      `INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,unread_count)
       VALUES($1,$2,$3,'open','hello',now() - make_interval(hours => $4),$5) RETURNING id`, [accountA, users.owner.id, contact.id, hoursAgo, unread]);
    for (let i = 1; i <= 12; i += 1)
      await db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
        VALUES($1,$2,'customer','text',$3,now() - make_interval(hours => $4) - make_interval(mins => $5))`, [accountA, chat.id, `${name} line ${i}.`, hoursAgo, 13 - i]);
    ids.push(chat.id);
  }
  return ids;
});
const chatRow = (id: string) => withDb(async (db) => (await db.query('SELECT status, assigned_agent_id, unread_count FROM conversations WHERE id=$1', [id])).rows[0]);
const openInbox = async (page: Page, query = '') => {
  await page.goto(`/whatsapp/inbox${query}`);
  await expect(page.locator('[data-status-menu]').first()).toBeVisible({ timeout: 90_000 });
};
const row = (page: Page, id: string) => page.locator(`button[data-conversation-id="${id}"]`);
const menuItem = async (page: Page, id: string, name: string) => {
  await row(page, id).click({ button: 'right' });
  await page.getByRole('menuitem', { name, exact: true }).click();
};
const box = (page: Page) => page.locator('[data-support-area="inbox.thread"] textarea');
const tab = (page: Page, id: string) => page.locator(`[data-chat-tab="${id}"]`);
const preview = (page: Page) => page.locator('[data-chat-preview]');
/** The focus on nothing: where a key press goes after a click on empty space. */
const letGo = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

test.describe('shortcuts, chat tabs and preview', () => {
  test.use({ actionTimeout: 60_000, viewport: wide });
  test.beforeEach(() => setShortcuts(false));
  test.afterEach(() => setShortcuts(false));

  test('each shortcut does what its button does, and none while typing or with a window open', async ({ page }, info) => {
    test.slow();
    const { users } = fixtures();
    const [chat, other] = await seedChats(['Keys', 'Other'], info.retry);
    await login(page, users.agent);
    await openInbox(page, `?c=${chat}`);
    await expect(box(page)).toBeVisible({ timeout: 60_000 });
    // Off until the member turns them on.
    await letGo(page);
    for (const key of ['e', 'a', '?']) await page.keyboard.press(key);
    await expect(page.locator('[data-assign-list], [data-shortcut-help]')).toHaveCount(0);
    expect((await chatRow(chat)).status).toBe('open');

    await page.locator('[data-shortcuts-open]').click();
    const help = page.locator('[data-shortcut-help]');
    await expect(help.locator('kbd')).toHaveCount(6);
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/inbox-layout'));
    await help.locator('[data-shortcuts-switch]').click();
    expect((await saved).ok()).toBe(true);
    // A window is open: E does nothing.
    await page.keyboard.press('e');
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);

    // Not while typing.
    await box(page).click();
    await page.keyboard.type('earmp?');
    await expect(box(page)).toHaveValue('earmp?');
    await box(page).fill('');
    await letGo(page);
    await page.keyboard.press('Control+e');
    expect(await chatRow(chat)).toMatchObject({ status: 'open', assigned_agent_id: null });

    await page.keyboard.press('?');
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);
    await letGo(page);
    await page.keyboard.press('r');
    await expect(box(page)).toBeFocused();
    await expect(box(page)).toHaveValue('');
    await letGo(page);
    await page.keyboard.press('a');
    await expect(page.locator('[data-assign-list]')).toBeVisible();
    await expect(page.locator('[data-assign-list] [data-open-count]').first()).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-assign-list]')).toHaveCount(0);
    await letGo(page);
    await page.keyboard.press('e');
    await expect(page.locator('[data-thread-channel]').getByRole('button', { name: en.Inbox.messageThread.reopen, exact: true })).toBeVisible();
    await expect.poll(async () => (await chatRow(chat)).status).toBe('closed');
    await page.keyboard.press('e');
    await expect.poll(async () => (await chatRow(chat)).status).toBe('open');
    await page.keyboard.press('m');
    await expect.poll(async () => (await chatRow(chat)).assigned_agent_id).toBe(users.agent.id);
    // P: the row with the focus, and the focus goes back to it.
    await row(page, other).focus();
    await page.keyboard.press('p');
    await expect(preview(page).locator('[data-preview-message]')).toHaveCount(10);
    await expect(preview(page).getByText('Other line 12.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(preview(page)).toHaveCount(0);
    await expect(row(page, other)).toBeFocused();
  });

  test('tabs keep typed text, stay after a reload, work by keyboard and close with their chat', async ({ page }, info) => {
    test.slow();
    const { users, accountA } = fixtures();
    const chats = await seedChats(['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'], info.retry);
    const [one, two, three] = chats;
    await login(page, users.agent);
    await openInbox(page);
    await menuItem(page, one, t.tabs.open);
    await expect(tab(page, one).locator('[aria-current="true"]')).toBeVisible();
    await box(page).fill('for one');
    await menuItem(page, two, t.tabs.open);
    await expect(page.locator('[data-chat-tab]')).toHaveCount(2);
    await expect(box(page)).toHaveValue('');
    // A note comes back as a note, never as a reply.
    await page.getByRole('radio', { name: en.Inbox.composer.tabNote }).click();
    await box(page).fill('a note for two');
    await tab(page, one).locator('[data-chat-tab-open]').click();
    await expect(box(page)).toHaveValue('for one');
    await expect(page.getByRole('textbox', { name: en.Inbox.composer.messageLabel, exact: true })).toHaveValue('for one');
    await expect(page.locator('[data-thread-channel]')).toHaveCount(1);
    await tab(page, two).locator('[data-chat-tab-open]').click();
    await expect(page.getByRole('textbox', { name: en.Inbox.composer.noteLabel, exact: true })).toHaveValue('a note for two');
    // Only ids are stored.
    expect(await page.evaluate(() => Object.entries(sessionStorage).filter(([key]) => key.startsWith('inbox:tabs:')).map(([, value]) => value))).toEqual([JSON.stringify([one, two])]);

    for (const id of chats.slice(2, 6)) await menuItem(page, id, t.tabs.open);
    await menuItem(page, chats[6], t.tabs.open);
    await expect(page.getByText('You can have 6 chats in tabs. Close one first.')).toBeVisible();
    await expect(page.locator('[data-chat-tab]')).toHaveCount(6);
    await page.reload();
    await expect(page.locator('[data-chat-tab]')).toHaveCount(6, { timeout: 90_000 });

    // The chat is deleted: its tab closes, and the thread with it.
    await tab(page, three).locator('[data-chat-tab-open]').click();
    await expect(tab(page, three).locator('[aria-current="true"]')).toBeVisible();
    await withDb((db) => db.query('DELETE FROM conversations WHERE id=$1 AND account_id=$2', [three, accountA]));
    await expect(tab(page, three)).toHaveCount(0, { timeout: 60_000 });
    await expect(page.locator('[data-thread-channel]')).toHaveCount(0);

    // Delete closes a tab and the focus moves to the next one.
    const first = tab(page, one).locator('[data-chat-tab-open]');
    await first.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`c=${one}`));
    await page.keyboard.press('Delete');
    await expect(tab(page, one)).toHaveCount(0);
    await expect(tab(page, two).locator('[data-chat-tab-open]')).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`c=${two}`));
    await page.getByRole('button', { name: /^Close tab Four/ }).click();
    await expect(page.locator('[data-chat-tab]')).toHaveCount(3);

    // Limited to other numbers, the member may see none of these chats: the tabs close when the inbox catches up.
    const limit = 'account_id=$1 AND user_id=$2';
    try {
      await withDb((db) => db.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [accountA, users.agent.id]));
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(page.locator('[data-chat-tab]')).toHaveCount(0, { timeout: 30_000 });
      await expect(page.locator('[data-thread-channel]')).toHaveCount(0);
    } finally {
      await withDb((db) => db.query(`DELETE FROM member_channel_scopes WHERE ${limit}`, [accountA, users.agent.id]));
    }
    await page.reload();
    await menuItem(page, two, t.tabs.open);
    await expect(page.locator('[data-chat-tab]')).toHaveCount(1);

    // Computers only.
    await page.setViewportSize({ width: 1000, height: 800 });
    await expect(page.locator('[data-chat-tabs]')).toHaveCount(0);
  });

  test('sign-out forgets the tabs', async ({ page }, info) => {
    test.slow();
    const [chat] = await seedChats(['Leaving'], info.retry);
    await login(page, fixtures().users.agent);
    await openInbox(page);
    await menuItem(page, chat, t.tabs.open);
    await expect(tab(page, chat)).toBeVisible();
    await page.getByTestId('account-menu').click();
    await page.getByRole('menuitem', { name: en.Sidebar.menuSignOut }).click();
    await expect(page).toHaveURL(/login/, { timeout: 60_000 });
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('inbox:tabs:')))).toEqual([]);
  });

  test('the preview marks nothing as read, sends once, and never repeats a failed or unclear send', async ({ page }, info) => {
    test.slow();
    const [chat] = await seedChats(['Peek'], info.retry, { unread: 3 });
    const [old] = await seedChats(['Late'], info.retry, { hoursAgo: 30 });
    await login(page, fixtures().users.agent);
    await openInbox(page);
    await expect(row(page, chat)).toBeVisible();
    const told: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET' && /mark_conversation_read|unread|typing|presence/.test(request.url() + (request.postData() ?? ''))) told.push(request.url());
    });
    await menuItem(page, chat, t.preview.action);
    await expect(preview(page).locator('[data-preview-message]')).toHaveCount(10);
    await expect(preview(page).getByText('Peek line 2.')).toHaveCount(0);
    const text = preview(page).locator('[data-preview-text]');
    const sends: unknown[] = [];
    let reply: { status?: number; json: object } | 'abort' = { status: 400, json: { error: 'Refused by the test', code: 'test' } };
    await page.route('**/api/whatsapp/send', (route) => {
      sends.push(route.request().postDataJSON());
      return reply === 'abort' ? route.abort() : route.fulfill(reply);
    });
    await text.fill('Hello from the preview');
    await page.keyboard.press('Enter');
    await expect(preview(page).getByText('Refused by the test')).toBeVisible();
    // Refused for certain: the words are back, and nothing goes out by itself.
    await expect(text).toHaveValue('Hello from the preview');
    reply = 'abort';
    await preview(page).locator('[data-preview-send]').click();
    await expect(preview(page).locator('[data-failure-reason="connection_lost"]')).toBeVisible();
    await expect(text).toHaveValue('');
    expect(sends).toHaveLength(2);
    reply = { json: { success: true, message_id: crypto.randomUUID() } };
    await text.fill('Second');
    await preview(page).locator('[data-preview-send]').click();
    await expect(text).toHaveValue('');
    await expect(preview(page).locator('[data-preview-message]').last()).toContainText('Second');
    expect(sends).toHaveLength(3);
    expect(sends[2]).toEqual({ conversation_id: chat, message_type: 'text', content_text: 'Second' });
    // On a phone, upright and sideways, the sheet never scrolls its own top away and Send stays inside it.
    const wide = page.viewportSize()!;
    for (const size of [{ width: 375, height: 760 }, { width: 740, height: 375 }]) {
      await page.setViewportSize(size);
      await text.focus();
      expect(await preview(page).evaluate((sheet) => {
        sheet.scrollTop = 50;
        const button = sheet.querySelector('[data-preview-send]')!.getBoundingClientRect();
        return { top: sheet.scrollTop, inside: button.bottom <= sheet.getBoundingClientRect().bottom };
      })).toEqual({ top: 0, inside: true });
    }
    await page.setViewportSize(wide);
    await page.keyboard.press('Escape');
    await expect(preview(page)).toHaveCount(0);
    expect(told).toEqual([]);
    expect((await chatRow(chat)).unread_count).toBe(3);
    await expect(row(page, chat)).toHaveAttribute('data-unread', 'true');

    // The window is closed: no box, only the way to the chat.
    await page.locator('[data-list-search]').first().fill(`Late ${fixtures().runId}`);
    await menuItem(page, old, t.preview.action);
    await expect(preview(page).locator('[data-preview-closed]')).toBeVisible();
    await expect(preview(page).locator('[data-preview-text]')).toHaveCount(0);
    await preview(page).locator('[data-preview-open]').click();
    await expect(page).toHaveURL(new RegExp(`c=${old}`));
    await expect(preview(page)).toHaveCount(0);
  });

  test('with the switch off none of it shows, also with shortcuts turned on before', async ({ page }, info) => {
    test.slow();
    await setShortcuts(true);
    const [chat] = await seedChats(['Plain'], info.retry);
    await page.route('**/api/account/channels', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      delete body.findTools;
      return route.fulfill({ response, json: body });
    });
    await login(page, fixtures().users.agent);
    await openInbox(page, `?c=${chat}`);
    await expect(box(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-shortcuts-open], [data-chat-tabs]')).toHaveCount(0);
    await letGo(page);
    for (const key of ['?', 'p', 'a', 'e']) await page.keyboard.press(key);
    await expect(page.locator('[data-shortcut-help], [data-chat-preview], [data-assign-list]')).toHaveCount(0);
    await row(page, chat).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: en.Inbox.rowMenu.pin })).toBeVisible();
    for (const name of [t.preview.action, t.tabs.open]) await expect(page.getByRole('menuitem', { name, exact: true })).toHaveCount(0);
    expect((await chatRow(chat)).status).toBe('open');
  });
});
