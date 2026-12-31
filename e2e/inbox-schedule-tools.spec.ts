import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import ar from '../messages/ar.json';
import { fixtures, login, settled } from './fixtures';
import { withDb } from './journeys';

// A04 part 2: the holding reply's settings (237), repeats, pause, change and duplicate of scheduled messages (218), and a reminder
// about one message, also by email (197). INBOX_WAIT_REPLY_ENABLED and INBOX_SCHEDULE_TOOLS_ENABLED are set in
// scripts/e2e-server.cjs. Nothing is sent: every scheduled time lies ahead and no job runs here.
const wait = en.inboxSettings.waitReply;
const s = en.Inbox.scheduled;
const r = en.Inbox.reminders;
const bar = en.SettingsRedesign.saveBar;

const clear = () => withDb(async (db) => {
  const { accountA, users } = fixtures();
  await db.query("DELETE FROM conversations USING contacts c WHERE conversations.contact_id=c.id AND c.account_id=$1 AND c.phone LIKE '9178%'", [accountA]);
  await db.query('DELETE FROM notifications WHERE user_id=$1', [users.agent.id]);
  await db.query(`UPDATE workspace_inbox_settings SET wait_reply_whatsapp_enabled=false, wait_reply_instagram_enabled=false, wait_reply_text=NULL,
    wait_reply_minutes=NULL, wait_reply_sooner_when_offline=false, wait_reply_later_in_chat=false WHERE account_id=$1`, [accountA]);
});
const settings = () => withDb(async (db) => (await db.query(`SELECT wait_reply_whatsapp_enabled AS wa, wait_reply_text AS text, wait_reply_minutes AS minutes,
  wait_reply_sooner_when_offline AS sooner FROM workspace_inbox_settings WHERE account_id=$1`, [fixtures().accountA])).rows[0]);
/** A WhatsApp chat whose window is open: an old message, `between` newer ones and a last one. */
const seedChat = (between = 0) => withDb(async (db) => {
  const { accountA, users, runId } = fixtures();
  const { rows: [contact] } = await db.query('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
    [accountA, users.owner.id, `Plan chat ${runId}`, `9178${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`]);
  const { rows: [chat] } = await db.query(
    "INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','hello',now()) RETURNING id", [accountA, users.owner.id, contact.id]);
  const add = async (text: string, minutes: number) => (await db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
    VALUES($1,$2,'customer','text',$3,'delivered',now() - $4 * interval '1 minute') RETURNING id`, [accountA, chat.id, text, minutes])).rows[0].id as string;
  const old = await add('Can you call me about the blue one?', 900);
  await db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
    SELECT $1,$2,'customer','text','filler '||n,'delivered',now() - (n + 10) * interval '1 minute' FROM generate_series(1,$3::int) n`, [accountA, chat.id, between]);
  return { id: chat.id as string, old, newest: await add('hello', 2) };
});
const planned = (chat: string) => withDb(async (db) => (await db.query(`SELECT status, content, repeat_rule, repeat_until::text AS until, send_at FROM scheduled_replies
  WHERE conversation_id=$1 ORDER BY created_at`, [chat])).rows);

/** For the pictures someone looks at: E2E_SHOTS names a folder. */
const shot = (page: Page, name: string) => (process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, animations: 'disabled' }) : null);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const phone = { width: 390, height: 844 };
const dark = (page: Page) => page.evaluate(() => { document.documentElement.dataset.mode = 'dark'; });
const arabic = async (page: Page) => {
  // A locale answer still on its way would set the cookie back to English.
  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({ json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'ar'] } }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL(page.url()).origin, httpOnly: true, sameSite: 'Lax' }]);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
};
const dialog = (page: Page) => page.getByRole('dialog');
const openSchedule = async (page: Page, name = en.Inbox.composer.moreActions) => {
  await page.getByRole('button', { name, exact: true }).click();
  await page.locator('[data-follow-up-schedule]').click();
  await expect(dialog(page)).toBeVisible();
};
const rows = (page: Page) => page.locator('[data-scheduled]');
const act = async (page: Page, action: string) => {
  await rows(page).first().locator('[data-scheduled-menu]').click();
  await page.locator(`[data-scheduled-action="${action}"]`).click();
};

test.describe('holding reply, scheduled messages and reminders', () => {
  test.use({ actionTimeout: 60_000, viewport: { width: 1440, height: 900 } });
  test.beforeEach(clear);
  test.afterEach(clear);

  test('237: an admin writes the holding reply; what is missing or refused keeps the words', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    await page.goto('/settings?tab=inbox#wait-reply');
    const card = page.locator('#wait-reply');
    const text = page.locator('#wait-reply-text'), minutes = page.locator('#wait-reply-minutes');
    await expect(card.getByText(wait.limits)).toBeVisible();
    await expect(text).toHaveValue('');
    const save = page.getByRole('button', { name: bar.save, exact: true });
    const whatsapp = card.getByRole('switch', { name: wait.whatsapp, exact: true });
    await whatsapp.focus();
    await page.keyboard.press('Space');
    await save.click();
    await expect(page.locator('#wait-reply-text-error')).toHaveText(wait.textMissing);
    await expect(text).toBeFocused();
    await expect(minutes).toHaveAttribute('aria-invalid', 'true');
    await card.getByRole('button', { name: wait.useSuggestion, exact: true }).click();
    await expect(text).toBeFocused();
    await expect(text).toHaveValue(en.InboxWaitReply.suggestion);
    await expect(card.getByRole('button', { name: wait.useSuggestion, exact: true })).toHaveCount(0);
    await text.fill('One moment please.');
    await minutes.fill('15');
    await card.getByRole('switch', { name: wait.offline, exact: true }).click();
    await shot(page, 'wait-light');

    await page.route('**/api/inbox/settings', (route) => (route.request().method() === 'PUT' ? route.fulfill({ status: 400, json: { error: 'no', code: 'a_code_of_tomorrow' } }) : route.fallback()));
    await save.click();
    await expect(page.getByText(en.inboxSettings.error)).toBeVisible();
    await expect(text).toHaveValue('One moment please.');
    await page.unroute('**/api/inbox/settings');
    await save.click();
    await expect.poll(settings).toEqual({ wa: true, text: 'One moment please.', minutes: 15, sooner: true });
    await expect(save).toHaveCount(0);

    await page.setViewportSize(phone);
    await dark(page);
    await card.scrollIntoViewIfNeeded();
    expect(await fits(page)).toBe(true);
    await shot(page, 'wait-phone-dark');
    await arabic(page);
    await expect(text).toHaveValue('One moment please.');
    await expect(card.getByText(ar.inboxSettings.waitReply.limits)).toBeVisible();
    await text.scrollIntoViewIfNeeded();
    expect(await fits(page)).toBe(true);
    await shot(page, 'wait-phone-arabic');
  });

  test('237: an agent reads it and cannot change it', async ({ page }) => {
    await login(page, fixtures().users.agent);
    await page.goto('/settings?tab=inbox');
    await expect(page.locator('#wait-reply-text')).toBeDisabled();
    await expect(page.locator('#wait-reply').getByRole('switch', { name: wait.whatsapp, exact: true })).toHaveAttribute('aria-disabled', 'true');
  });

  test('218: a repeat is planned, paused, changed, copied and ended', async ({ page }) => {
    test.slow();
    const chat = await seedChat();
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat.id}`);
    const box = page.getByRole('textbox', { name: en.Inbox.composer.messageLabel, exact: true });
    await box.fill('Good morning');
    await openSchedule(page);
    const words = page.locator('[data-schedule-message]');
    await expect(words).toHaveValue('Good morning');
    await dialog(page).getByRole('button', { name: new RegExp(`^${r.presets.tomorrow}`) }).click();
    await dialog(page).getByRole('combobox', { name: s.repeat.label }).click();
    await page.getByRole('option', { name: s.repeat.daily, exact: true }).click();
    await expect(dialog(page).getByText(s.repeat.hint.replace('{count}', '3'))).toBeVisible();
    await shot(page, 'schedule-light');

    // Refused: the window and the words stay.
    await page.route('**/api/inbox/scheduled-replies', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 409, json: { error: 'repeatNotPossible', reason: 'opted_out' } }) : route.fallback()));
    const confirm = dialog(page).getByRole('button', { name: s.confirm, exact: true });
    await confirm.click();
    await expect(page.getByText(s.errors.repeatNotPossible)).toBeVisible();
    await expect(page.getByText(s.reason.opted_out)).toBeVisible();
    await expect(words).toHaveValue('Good morning');
    await page.unroute('**/api/inbox/scheduled-replies');
    await confirm.click();
    // The window fades out; until then its field is called Message too.
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(1);
    await expect(box).toHaveValue('');
    await expect(rows(page)).toContainText(s.repeat.daily);
    expect(await planned(chat.id)).toMatchObject([{ status: 'pending', content: 'Good morning', repeat_rule: 'daily' }]);
    await shot(page, 'scheduled-row-light');

    // Pause and go on, by keyboard; the focus stays with the row.
    await rows(page).locator('[data-scheduled-menu]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-scheduled-action="pause"]')).toBeVisible();
    await shot(page, 'scheduled-menu-light');
    await page.locator('[data-scheduled-action="pause"]').press('Enter');
    await expect(rows(page)).toHaveAttribute('data-scheduled', 'paused');
    await expect(rows(page).locator('[data-scheduled-menu]')).toBeFocused();
    await act(page, 'resume');
    await expect(rows(page)).toHaveAttribute('data-scheduled', 'pending');

    await act(page, 'edit');
    await expect(dialog(page).getByRole('heading', { name: s.editTitle })).toBeVisible();
    await words.fill('Good morning!');
    await dialog(page).getByRole('combobox', { name: s.repeat.label }).click();
    await page.getByRole('option', { name: s.repeat.weekly, exact: true }).click();
    await dialog(page).getByRole('button', { name: s.save, exact: true }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toContainText(s.repeat.weekly);
    expect(await planned(chat.id)).toMatchObject([{ status: 'pending', content: 'Good morning!', repeat_rule: 'weekly' }]);

    // A copy has the words and no time; what the composer holds stays.
    await box.fill('Something else');
    await act(page, 'duplicate');
    await expect(words).toHaveValue('Good morning!');
    await expect(dialog(page).getByRole('button', { name: s.confirm, exact: true })).toBeDisabled();
    await dialog(page).getByRole('button', { name: new RegExp(`^${r.presets.threeHours}`) }).click();
    await dialog(page).getByRole('button', { name: s.confirm, exact: true }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(2);
    await expect(box).toHaveValue('Something else');

    // Sorted by time: the copy is first. Ending the repeat leaves it.
    await rows(page).nth(1).locator('[data-scheduled-menu]').click();
    await page.getByRole('menuitem', { name: s.endRepeat, exact: true }).click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).locator('[data-scheduled-menu]')).toBeFocused();
    expect((await planned(chat.id)).map((row) => row.status)).toEqual(['cancelled', 'pending']);
  });

  test('218: a paused message whose time has passed asks for a new one; phone width, dark and Arabic', async ({ page }) => {
    test.slow();
    const chat = await seedChat();
    await withDb((db) => db.query(`INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at)
      VALUES($1,$2,'whatsapp',$3,'Your order is ready to collect at the shop near the station',now() + interval '2 days')`, [fixtures().accountA, chat.id, fixtures().users.agent.id]));
    await page.setViewportSize(phone);
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat.id}`);
    await act(page, 'pause');
    await expect(rows(page)).toHaveAttribute('data-scheduled', 'paused');
    await page.route('**/api/inbox/scheduled-replies/*', (route) => (route.request().postDataJSON()?.send_at ? route.fallback() : route.fulfill({ status: 409, json: { error: 'newTimeNeeded' } })));
    await act(page, 'resume');
    await expect(dialog(page).getByRole('heading', { name: s.newTimeTitle })).toBeVisible();
    await dark(page);
    expect(await fits(page)).toBe(true);
    await shot(page, 'resume-phone-dark');
    await dialog(page).getByRole('button', { name: new RegExp(`^${r.presets.tomorrow}`) }).click();
    await dialog(page).getByRole('button', { name: s.resume, exact: true }).click();
    await expect(rows(page)).toHaveAttribute('data-scheduled', 'pending');
    await page.unroute('**/api/inbox/scheduled-replies/*');

    await arabic(page);
    const sa = ar.Inbox.scheduled;
    await expect(rows(page)).toContainText(sa.status.pending);
    await openSchedule(page, ar.Inbox.composer.moreActions);
    await dialog(page).getByRole('combobox', { name: sa.repeat.label }).click();
    await page.getByRole('option', { name: sa.repeat.weekdays, exact: true }).click();
    expect(await fits(page)).toBe(true);
    await shot(page, 'schedule-phone-arabic');
  });

  test('197: a reminder about one message, also by email, and its alert opens the chat there', async ({ page }) => {
    test.slow();
    // More than two pages lie between the message and the end of the chat.
    const chat = await seedChat(120);
    // Only the schedule tools lead there: the copied links of A01 are off.
    await page.route('**/api/account/channels', async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, json: { ...(await answer.json()), chatTools: undefined } });
    });
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat.id}`);
    const message = (id: string) => page.locator(`[data-message-id="${id}"]`);
    await message(chat.newest).locator('p.customer-text').hover();
    await message(chat.newest).locator('[data-message-more]').click();
    await page.locator('[data-message-remind]').click();
    await expect(dialog(page).getByText(r.aboutMessage)).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: r.snooze, exact: true })).toHaveCount(0);
    const email = dialog(page).getByRole('checkbox', { name: new RegExp(`^${r.alsoEmail}`) });
    await expect(email).not.toBeChecked();
    await email.focus();
    await page.keyboard.press('Space');
    await expect(email).toBeChecked();
    await shot(page, 'remind-light');
    await dialog(page).getByRole('button', { name: r.save, exact: true }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('[data-reminder-banner]')).toBeVisible();
    const stored = () => withDb(async (db) => (await db.query('SELECT message_id::text AS message_id, also_email, kind FROM conversation_reminders WHERE conversation_id=$1', [chat.id])).rows);
    expect(await stored()).toEqual([{ message_id: chat.newest, also_email: true, kind: 'reminder' }]);
    await page.locator('[data-reminder-banner]').getByRole('button', { name: r.change, exact: true }).click();
    await expect(email).toBeChecked();
    await email.click();
    await dialog(page).getByRole('button', { name: r.save, exact: true }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await stored()).toMatchObject([{ also_email: false }]);

    // The alert, from the open chat and then as the link of an email.
    await withDb((db) => db.query(`INSERT INTO notifications(account_id,user_id,type,title,conversation_id,link) VALUES($1,$2,'automation_notice','Reminder about it',$3,$4)`,
      [fixtures().accountA, fixtures().users.agent.id, chat.id, `/inbox?c=${chat.id}&m=${chat.old}`]));
    await expect(message(chat.old)).toHaveCount(0);
    await page.goto('/notifications');
    await page.getByText('Reminder about it', { exact: true }).first().click();
    await expect(message(chat.old)).toBeInViewport({ timeout: 60_000 });
    await page.goto(`/inbox?c=${chat.id}&m=${chat.old}`);
    await expect(message(chat.old)).toBeInViewport({ timeout: 60_000 });
    await shot(page, 'remind-opened-light');
    // The jump is done once: its message leaves the address, the chat stays; the same link in the open chat jumps again.
    await expect(page).toHaveURL(new RegExp(`[?]c=${chat.id}$`));
    await message(chat.newest).scrollIntoViewIfNeeded();
    await expect(message(chat.old)).not.toBeInViewport();
    await page.evaluate((link) => window.history.pushState(null, '', link), `?c=${chat.id}&m=${chat.old}`);
    await expect(message(chat.old)).toBeInViewport({ timeout: 60_000 });

    await page.setViewportSize(phone);
    await arabic(page);
    await page.locator('[data-reminder-banner]').getByRole('button', { name: ar.Inbox.reminders.change, exact: true }).click();
    await expect(dialog(page).getByText(ar.Inbox.reminders.alsoEmail)).toBeVisible();
    await dark(page);
    expect(await fits(page)).toBe(true);
    await shot(page, 'remind-phone-arabic-dark');
  });

  test('with the switch off the chat is as before', async ({ page }) => {
    test.slow();
    const chat = await seedChat();
    await withDb((db) => db.query(`INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at)
      VALUES($1,$2,'whatsapp',$3,'Later',now() + interval '2 days')`, [fixtures().accountA, chat.id, fixtures().users.agent.id]));
    await page.route('**/api/inbox/conversations?*', async (route) => {
      const answer = await route.fetch();
      const body = await answer.json();
      delete body.features?.schedule_tools;
      await route.fulfill({ response: answer, json: body });
    });
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat.id}`);
    await expect(page.locator('[data-follow-up-list]').getByRole('button', { name: s.cancel, exact: true })).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await openSchedule(page);
    await expect(dialog(page).getByRole('combobox')).toHaveCount(0);
    await expect(dialog(page).getByRole('button', { name: new RegExp(`^${r.presets.tomorrow}`) })).toHaveCount(0);
  });
});
