import { expect, test } from '@playwright/test';
import en from '../messages/en.json';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// A01: the tools inside an open chat. The switches are set in scripts/e2e-server.cjs. Every send is answered here, so
// nothing reaches WhatsApp.
const t = en.ChatTools;

test('search, link, star, files and forward in a chat', async ({ page, context }, info) => {
  test.slow();
  const { accountA, runId, users } = fixtures();
  const key = `${runId}${info.retry}`;
  const word = `pineapple${key}`;
  const db = await testDatabase();
  const chats: string[] = [];
  let old = '', newest = '';
  try {
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
    for (const n of [0, 1]) {
      const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)',
        [accountA, users.owner.id, `Tools${n} ${key}`, `9177${info.retry}${n}${String(parseInt(runId, 16) % 1e6).padStart(6, '0')}`]);
      chats.push(await one("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','hello',now())",
        [accountA, users.owner.id, contact]));
      await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hello',now() - interval '5 minutes')", [accountA, chats[n]]);
    }
    const add = (text: string, minutes: number) => one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text',$3,now() - $4 * interval '1 minute')", [accountA, chats[0], text, minutes]);
    old = await add(`*Bold* ${word} one`, 600);
    // More than two pages between the two hits.
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) SELECT $1,$2,'customer','text','filler '||n,now() - (n + 10) * interval '1 minute' FROM generate_series(1,120) n", [accountA, chats[0]]);
    newest = await add(`${word} two`, 2);
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,created_at) VALUES($1,$2,'customer','document','Quote.pdf','/api/whatsapp/media/2',now() - interval '3 minutes')", [accountA, chats[0]]);
  } finally {
    await db.end();
  }
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1500, height: 900 });
  await login(page, users.owner);
  await page.goto(`/whatsapp/inbox?c=${chats[0]}`);
  const message = (id: string) => page.locator(`[data-message-id="${id}"]`);
  await expect(message(newest)).toBeVisible({ timeout: 90_000 });
  await expect(message(old)).toHaveCount(0);

  // Search from the menu: the focus lands in the box; Enter goes to the older hit, pages back included; Escape gives the focus back.
  const more = page.locator('[data-thread-more]');
  const tool = async (name: string) => { await more.click(); await page.locator(`[data-thread-tool="${name}"]`).click(); };
  await tool('search');
  const box = page.locator('[data-chat-search] input');
  await expect(box).toBeFocused();
  await box.fill(word);
  await expect(page.locator('[data-chat-search-count]')).toHaveText('1 of 2', { timeout: 60_000 });
  await box.press('Enter');
  await expect(page.locator('[data-chat-search-count]')).toHaveText('2 of 2');
  await expect(message(old)).toBeInViewport({ timeout: 60_000 });
  await expect(message(old).locator('strong')).toHaveText('Bold');
  await box.press('Shift+Enter');
  await expect(message(newest)).toBeInViewport();
  // Cleared while it searches: nothing keeps spinning. Escape closes it from its buttons too.
  await page.route('**/api/inbox/search?*', () => {});
  await box.fill('kiwi');
  await expect(page.locator('[data-chat-search] .animate-spin')).toBeVisible();
  await box.fill('');
  await expect(page.locator('[data-chat-search] .animate-spin')).toHaveCount(0);
  await page.unroute('**/api/inbox/search?*');
  await page.getByRole('button', { name: t.search.close }).press('Escape');
  await expect(page.locator('[data-chat-search]')).toHaveCount(0);

  // Star and copy the link of the old message; the starred list leads back to it.
  await box.waitFor({ state: 'detached' });
  await message(old).scrollIntoViewIfNeeded();
  const menu = async (id: string, item: string) => {
    await message(id).locator('p.customer-text').hover();
    await message(id).locator('[data-message-more]').click();
    await page.getByRole('menuitem', { name: item, exact: true }).click();
  };
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/star'));
  await menu(old, t.star);
  expect((await saved).ok()).toBe(true);
  await expect(message(old).locator('[data-message-star]')).toBeVisible();
  await menu(old, t.copyLink);
  await expect(page.getByText(t.linkCopied)).toBeVisible();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(link).search).toBe(`?c=${chats[0]}&m=${old}`);

  await tool('starred');
  const panel = page.locator('[data-chat-tool="starred"]');
  await expect(panel.getByRole('heading')).toBeFocused();
  await panel.getByRole('button', { name: new RegExp(word) }).click();
  await expect(message(old)).toBeInViewport();
  await panel.getByRole('heading').focus();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(more).toBeFocused();

  await tool('files');
  const files = page.locator('[data-chat-tool="files"]');
  await files.getByRole('radio', { name: t.files.document }).click();
  await expect(files.getByText('Quote.pdf')).toBeVisible({ timeout: 60_000 });
  // Deleted by the customer meanwhile: the open panel reads again.
  const events = await testDatabase();
  await events.query("UPDATE messages SET deleted_by_customer_at=now() WHERE conversation_id=$1 AND content_type='document'", [chats[0]]).finally(() => events.end());
  await expect(files.getByText(en.Inbox.bubble.deletedByCustomerKept)).toBeVisible({ timeout: 30_000 });
  await files.getByRole('button', { name: 'Close' }).click();

  // Forward the newest message; the second chat is asked for once, and its answer stays on screen.
  const sends: unknown[] = [];
  await page.route('**/api/whatsapp/send', async (route) => {
    sends.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"file_not_stored","code":"file_not_stored"}' });
  });
  await menu(newest, t.forward.action);
  const bar = page.locator('[data-forward-bar]');
  await expect(bar).toContainText('1 of 10 selected');
  await bar.getByRole('button', { name: t.forward.action }).click();
  const dialog = page.locator('[data-forward-dialog]');
  await dialog.getByRole('searchbox').fill(`Tools1 ${key}`);
  await dialog.getByRole('checkbox').first().click();
  // Its number tells it from another chat of the same name: in the row and in the chosen chip.
  await expect(dialog.locator('[data-forward-detail]')).toHaveCount(2);
  await expect(dialog.locator('[data-forward-detail]').first()).toContainText('9177');
  await expect(dialog).toContainText('1 of 5 chats');
  await dialog.getByRole('button', { name: t.forward.send, exact: true }).click();
  await expect(dialog.locator('[data-forward-step="failed"]')).toContainText(t.forward.refusal.file_not_stored);
  expect(sends).toEqual([{ conversation_id: chats[1], forward_message_id: newest }]);
  await dialog.getByRole('button', { name: t.forward.done }).click();
  await expect(bar).toHaveCount(0);
  await expect(message(newest).locator('[data-message-more]')).toBeFocused();

  // On a phone, Back while it sends: the forward goes on and its result stays on screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/whatsapp/inbox');
  await page.locator(`[data-conversation-id="${chats[0]}"]`).click({ timeout: 90_000 });
  await expect(message(newest)).toBeVisible({ timeout: 60_000 });
  await page.unroute('**/api/whatsapp/send');
  sends.length = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/whatsapp/send', async (route) => {
    sends.push(route.request().postDataJSON());
    await held;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true}' });
  });
  await message(newest).locator('p.customer-text').click({ button: 'right' });
  await menu(newest, t.forward.action);
  await bar.getByRole('button', { name: t.forward.action }).click();
  await dialog.getByRole('searchbox').fill(key);
  await expect(dialog.getByRole('checkbox')).toHaveCount(2, { timeout: 60_000 });
  for (const n of [0, 1]) await dialog.getByRole('checkbox').nth(n).click();
  await dialog.getByRole('button', { name: t.forward.send, exact: true }).click();
  await expect.poll(() => sends.length).toBe(1);
  await page.goBack();
  await expect(page.locator('[data-thread-more]')).toHaveCount(0);
  await expect(dialog.locator('[data-forward-step="sending"]')).toBeVisible();
  release();
  await expect(dialog.locator('[data-forward-step="sent"]')).toHaveCount(2);
  expect(sends).toHaveLength(2);
  await dialog.getByRole('button', { name: t.forward.done }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(`[data-conversation-id="${chats[0]}"]`)).toBeVisible();

  // The link opens the chat at the message; an unknown chat says so.
  await page.goto(new URL(link).pathname + new URL(link).search);
  await expect(message(old)).toBeInViewport({ timeout: 90_000 });
  await page.goto('/inbox?c=00000000-0000-4000-8000-000000000000');
  await expect(page.getByText(t.chatUnavailable)).toBeVisible({ timeout: 60_000 });
});

test('a chat a colleague clears leaves the open search, files, starred list and forward', async ({ page }, info) => {
  test.slow();
  const { accountA, runId, users } = fixtures();
  const key = `clear${runId}${info.retry}`;
  const db = await testDatabase();
  try {
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
    const chats: string[] = [];
    for (const n of [0, 1]) {
      const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)',
        [accountA, users.owner.id, `Clear${n} ${key}`, `9179${info.retry}${n}${String(parseInt(runId, 16) % 1e6).padStart(6, '0')}`]);
      const chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','hello',now())", [accountA, users.owner.id, contact]);
      chats.push(chat);
      const text = await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text',$3)", [accountA, chat, `${key} text ${n}`]);
      await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url) VALUES($1,$2,'customer','document','Quote.pdf','/api/whatsapp/media/2')", [accountA, chat]);
      await db.query('INSERT INTO message_stars(account_id,user_id,message_id) VALUES($1,$2,$3)', [accountA, users.owner.id, text]);
    }
    /** What the worker leaves (src/lib/inbox/chat-delete-job.ts): no messages, and one event without a message id. */
    const clear = async (chat: string) => {
      await db.query('BEGIN');
      await db.query('DELETE FROM messages WHERE conversation_id=$1', [chat]);
      await db.query("DELETE FROM outbox_events WHERE account_id=$1 AND created_at=now() AND event_type='messages.DELETE'", [accountA]);
      await db.query(`INSERT INTO outbox_events(account_id,event_type,payload) VALUES($1::uuid,'messages.DELETE',
        jsonb_build_object('table','messages','eventType','DELETE','new',NULL,'old',jsonb_build_object('conversation_id',$2::text,'account_id',$1::uuid)))`, [accountA, chat]);
      await db.query('COMMIT');
    };
    await page.setViewportSize({ width: 1500, height: 900 });
    await login(page, users.owner);
    await page.goto(`/whatsapp/inbox?c=${chats[0]}`);
    const bubble = page.locator('[data-message-id]').filter({ hasText: `${key} text 0` });
    await expect(bubble).toBeVisible({ timeout: 90_000 });
    const tool = async (name: string) => { await page.locator('[data-thread-more]').click(); await page.locator(`[data-thread-tool="${name}"]`).click(); };
    await tool('search');
    await page.locator('[data-chat-search] input').fill(key);
    await expect(page.locator('[data-chat-search-count]')).toHaveText('1 of 1', { timeout: 60_000 });
    await tool('files');
    const files = page.locator('[data-chat-tool="files"]');
    await files.getByRole('radio', { name: t.files.document }).click();
    await expect(files.getByText('Quote.pdf')).toBeVisible({ timeout: 60_000 });
    await bubble.locator('p.customer-text').hover();
    await bubble.locator('[data-message-more]').click();
    await page.getByRole('menuitem', { name: t.forward.action, exact: true }).click();
    await expect(page.locator('[data-forward-bar]')).toBeVisible();
    await clear(chats[0]);
    await expect(files.getByText(t.files.empty)).toBeVisible({ timeout: 30_000 });
    await expect(bubble).toHaveCount(0);
    await expect(page.locator('[data-chat-search]')).toHaveCount(0);
    await expect(page.locator('[data-forward-bar]')).toHaveCount(0);

    // The starred list of every chat, while another chat is cleared.
    await page.getByRole('button', { name: t.starred }).click();
    const starred = page.locator('[data-starred-dialog]');
    await expect(starred.getByText(`${key} text 1`)).toBeVisible({ timeout: 60_000 });
    await expect(starred.getByText(`${key} text 0`)).toHaveCount(0);
    await clear(chats[1]);
    await expect(starred.getByText(`${key} text 1`)).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await db.end();
  }
});

test('sort, mute, unread for me and the starred messages in the chat list', async ({ page, browser }, info) => {
  test.slow();
  const { accountA, runId, users } = fixtures();
  const key = `list${runId}${info.retry}`;
  const list = t.list;
  const db = await testDatabase();
  const chats: string[] = [];
  let starred = '';
  try {
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
    // Minutes since the customer wrote; the last one has an answer since, so it waits for nothing and is the newest.
    for (const [n, minutes] of [180, 60, 30].entries()) {
      const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)',
        [accountA, users.owner.id, `Row${n} ${key}`, `9178${info.retry}${n}${String(parseInt(runId, 16) % 1e6).padStart(6, '0')}`]);
      const text = n === 0 ? '*Order* ```A-17```' : `hello ${n}`;
      const chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open',$4,now() - $5 * interval '1 minute')",
        [accountA, users.owner.id, contact, text, n === 2 ? 5 : minutes]);
      chats.push(chat);
      const message = await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text',$3,now() - $4 * interval '1 minute')", [accountA, chat, text, minutes]);
      if (n === 0) starred = message;
      if (n === 2) await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at) VALUES($1,$2,'agent','text','answered','sent',now() - interval '5 minutes')", [accountA, chat]);
    }
    await db.query('INSERT INTO message_stars(account_id,user_id,message_id) VALUES($1,$2,$3)', [accountA, users.owner.id, starred]);

    await page.setViewportSize({ width: 1500, height: 900 });
    await login(page, users.owner);
    await page.goto('/whatsapp/inbox');
    const rows = page.locator('[data-conversation-id]');
    const row = (id: string) => page.locator(`[data-conversation-id="${id}"]`);
    const order = () => rows.evaluateAll((all) => all.map((el) => el.getAttribute('data-conversation-id')));
    const onlyMine = async () => {
      await page.locator('[data-list-search]').fill(key);
      await expect(rows).toHaveCount(3, { timeout: 90_000 });
    };
    await onlyMine();
    await expect.poll(order).toEqual([chats[2], chats[1], chats[0]]);
    await expect(row(chats[0]).locator('strong')).toHaveText('Order');

    // Sort: the longest waiting first; the choice is still there after a reload.
    const sortMenu = page.locator('[data-sort-menu]');
    await sortMenu.click();
    const kept = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/inbox-sort'));
    await page.getByRole('menuitemradio', { name: list.waiting }).click();
    expect((await kept).ok()).toBe(true);
    await expect.poll(order).toEqual([chats[0], chats[1], chats[2]]);
    await page.reload();
    await expect(sortMenu).toHaveAttribute('data-sort-menu', 'waiting', { timeout: 90_000 });
    await onlyMine();
    await expect.poll(order).toEqual([chats[0], chats[1], chats[2]]);

    // Mute from the row's menu, unmute from the open chat's.
    await row(chats[1]).click({ button: 'right' });
    await page.getByRole('menuitem', { name: list.mute, exact: true }).click();
    await expect(row(chats[1]).locator('[data-row-muted]')).toBeVisible();
    await expect.poll(async () => (await (await page.request.get('/api/inbox/muted')).json()).conversation_ids).toContain(chats[1]);
    await row(chats[1]).click();
    const tool = async (name: string) => { await page.locator('[data-thread-more]').click(); await page.locator(`[data-thread-tool="${name}"]`).click(); };
    await tool('mute');
    await expect(row(chats[1]).locator('[data-row-muted]')).toHaveCount(0);

    // Many at once, in the bulk bar.
    await page.locator('[data-select-mode]').click();
    for (const id of [chats[0], chats[2]]) await row(id).click();
    await page.locator('[data-bulk-mark]').click();
    await page.locator('[data-bulk-mute="mute"]').click();
    await expect(page.locator('[data-row-muted]')).toHaveCount(2);

    // Unread for me from the open chat: it closes, stays unread, and opening it takes the mark away.
    await row(chats[1]).click();
    await expect(page.locator('[data-thread-more]')).toBeVisible();
    await tool('unread-for-me');
    await expect(row(chats[1])).toHaveAttribute('data-unread', 'true');
    await expect(page.locator('[data-thread-more]')).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]c=/);
    await page.reload();
    await onlyMine();
    await expect(row(chats[1])).toHaveAttribute('data-unread', 'true');
    // Another tab hears of a mark at once; one taken away on another device is noticed when the tab is shown again.
    const second = await page.context().newPage();
    await second.goto('/whatsapp/inbox');
    await second.locator('[data-list-search]').fill(key);
    const there = (id: string) => second.locator(`[data-conversation-id="${id}"]`);
    await expect(there(chats[1])).toHaveAttribute('data-unread', 'true', { timeout: 90_000 });
    await expect(there(chats[2])).not.toHaveAttribute('data-unread', 'true');
    await row(chats[2]).click({ button: 'right' });
    await page.getByRole('menuitem', { name: list.unreadForMe }).click();
    await expect(there(chats[2])).toHaveAttribute('data-unread', 'true');
    await db.query('UPDATE conversation_member_state SET unread_marked_at=NULL WHERE conversation_id=$1 AND user_id=$2', [chats[2], users.owner.id]);
    await second.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(there(chats[2])).not.toHaveAttribute('data-unread', 'true');
    await expect(there(chats[1])).toHaveAttribute('data-unread', 'true');
    await second.close();
    const cleared = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().endsWith('/unread-for-me'));
    await row(chats[1]).click();
    expect((await cleared).ok()).toBe(true);
    await row(chats[2]).click();
    await expect(row(chats[1])).not.toHaveAttribute('data-unread', 'true');

    // The starred messages of every chat lead to the message.
    await page.getByRole('button', { name: t.starred }).click();
    const dialog = page.locator('[data-starred-dialog]');
    await dialog.getByRole('button', { name: new RegExp(`Row0 ${key}`) }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(`[data-message-id="${starred}"]`)).toBeInViewport({ timeout: 60_000 });

    // A viewer has the same tools for themselves, and nothing for the team.
    const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
    const viewer = await context.newPage();
    await login(viewer, users.viewer);
    await viewer.goto('/whatsapp/inbox');
    const own = viewer.locator(`[data-conversation-id="${chats[1]}"]`);
    await viewer.locator('[data-list-search]').fill(key);
    await expect(own).toBeVisible({ timeout: 90_000 });
    await expect(viewer.locator('[data-select-mode]')).toHaveCount(0);
    await own.click({ button: 'right' });
    await expect(viewer.getByRole('menuitem')).toHaveText([en.FindTools.preview.action, en.FindTools.tabs.open, en.Inbox.rowMenu.pin, list.unreadForMe, list.mute]);
    await viewer.getByRole('menuitem', { name: list.unreadForMe }).click();
    await expect(own).toHaveAttribute('data-unread', 'true');
    const opened = viewer.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().endsWith('/unread-for-me'));
    await own.click();
    expect((await opened).ok()).toBe(true);
    await expect(own).not.toHaveAttribute('data-unread', 'true');
    await context.close();
  } finally {
    // The order is the member's own and stays: the other specs expect the usual one.
    await db.query('UPDATE member_preferences SET inbox_sort=NULL WHERE account_id=$1', [accountA]);
    await db.end();
  }
});
