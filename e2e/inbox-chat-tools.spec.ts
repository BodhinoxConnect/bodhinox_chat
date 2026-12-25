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
  await box.press('Escape');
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
  await expect(dialog).toContainText('1 of 5 chats');
  await dialog.getByRole('button', { name: t.forward.send, exact: true }).click();
  await expect(dialog.locator('[data-forward-step="failed"]')).toContainText(t.forward.refusal.file_not_stored);
  expect(sends).toEqual([{ conversation_id: chats[1], forward_message_id: newest }]);
  await dialog.getByRole('button', { name: t.forward.done }).click();
  await expect(bar).toHaveCount(0);
  await expect(message(newest).locator('[data-message-more]')).toBeFocused();

  // The link opens the chat at the message; an unknown chat says so.
  await page.goto(new URL(link).pathname + new URL(link).search);
  await expect(message(old)).toBeInViewport({ timeout: 90_000 });
  await page.goto('/inbox?c=00000000-0000-4000-8000-000000000000');
  await expect(page.getByText(t.chatUnavailable)).toBeVisible({ timeout: 60_000 });
});
