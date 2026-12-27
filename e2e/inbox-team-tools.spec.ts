import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { fixtures, login, settled } from './fixtures';
import { linkIn, mailTo, withDb } from './journeys';

// A03 part 2: the contact's owner (233), the name customers see (235), the alert for an assigned chat (236) and an invite by
// email (202). INBOX_TEAM_TOOLS_ENABLED and INVITE_EMAIL_ENABLED are set in scripts/e2e-server.cjs; the workspace settings start
// off and are taken back after each test. No message goes to Meta: the spec answers the sends itself.
const assign = en.inboxSettings.assignment;
const profile = en.Settings.profile;
const invite = en.Settings.invite;
const alerts = en.NotificationPreferences;
const bar = en.SettingsRedesign.saveBar;

const setNames = (shown: boolean, name: string | null = null) => withDb(async (db) => {
  const { accountA, users } = fixtures();
  await db.query(`INSERT INTO workspace_inbox_settings(account_id,show_agent_name) VALUES($1,$2)
    ON CONFLICT (account_id) DO UPDATE SET show_agent_name=EXCLUDED.show_agent_name, route_to_contact_owner=false`, [accountA, shown]);
  await db.query(`INSERT INTO member_preferences(account_id,user_id,customer_name) VALUES($1,$2,$3)
    ON CONFLICT (account_id,user_id) DO UPDATE SET customer_name=EXCLUDED.customer_name`, [accountA, users.agent.id, name]);
});
const settings = () => withDb(async (db) => (await db.query(
  'SELECT route_to_contact_owner, show_agent_name FROM workspace_inbox_settings WHERE account_id=$1', [fixtures().accountA])).rows[0]);
const clear = async () => {
  await setNames(false);
  await withDb(async (db) => {
    const { accountA, users } = fixtures();
    await db.query("DELETE FROM conversations USING contacts c WHERE conversations.contact_id=c.id AND c.account_id=$1 AND c.phone LIKE '9177%'", [accountA]);
    await db.query("DELETE FROM notification_preferences WHERE account_id=$1 AND user_id=$2 AND event='conversation_assigned'", [accountA, users.agent.id]);
    await db.query("DELETE FROM account_invitations WHERE account_id=$1 AND label LIKE '%@invite.example.invalid'", [accountA]);
  });
};
/** A WhatsApp chat whose window is open, with one text sent under a name. */
const seedChat = (label = 'Name chat') => withDb(async (db) => {
  const { accountA, users, runId } = fixtures();
  const { rows: [contact] } = await db.query('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
    [accountA, users.owner.id, `${label} ${runId}`, `9177${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`]);
  const { rows: [chat] } = await db.query(
    "INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','hello',now()) RETURNING id", [accountA, users.owner.id, contact.id]);
  await db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,sender_name,created_at) VALUES
    ($1,$2,'customer','text','hello','delivered',NULL,now() - interval '2 minutes'), ($1,$2,'agent','text','Your order is ready','sent','Asha',now() - interval '1 minute')`, [accountA, chat.id]);
  return chat.id as string;
});
/** For the pictures someone looks at: E2E_SHOTS names a folder. */
const shot = (page: Page, name: string) => (process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` }) : null);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const phone = { width: 390, height: 844 };
const dark = (page: Page) => page.evaluate(() => { document.documentElement.dataset.mode = 'dark'; });

/** This workspace has no number: the banner that says so comes once, late, and moves everything below it, also between a press and its release. */
const bannerShown = (page: Page) => expect(page.getByText(en.Inbox.page.whatsappNotConnected)).toBeVisible();

test.describe('team tools', () => {
  test.use({ actionTimeout: 60_000, viewport: { width: 1440, height: 900 } });
  test.beforeEach(clear);
  test.afterEach(clear);

  test('233 and 235: an admin turns both on with the keyboard; a refused save goes back', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    await page.goto('/settings?tab=assignment');
    const owner = page.getByRole('switch', { name: assign.routeToOwner, exact: true });
    const name = page.getByRole('switch', { name: en.inboxSettings.agentName.label, exact: true });
    await expect(owner).toHaveAttribute('aria-checked', 'false');
    await expect(name).toHaveAttribute('aria-checked', 'false');

    await page.route('**/api/inbox/settings', (route) => (route.request().method() === 'PUT'
      ? route.fulfill({ status: 400, json: { error: 'no', code: 'invalid_route_to_contact_owner' } }) : route.fallback()));
    await owner.focus();
    await page.keyboard.press('Space');
    await expect(page.getByText(assign.saveFailed)).toBeVisible();
    await expect(owner).toHaveAttribute('aria-checked', 'false');
    await expect(owner).toBeFocused();
    await page.unroute('**/api/inbox/settings');

    await page.keyboard.press('Space');
    await expect(owner).toHaveAttribute('aria-checked', 'true');
    await expect(owner).toBeFocused();
    await expect.poll(settings).toEqual({ route_to_contact_owner: true, show_agent_name: false });
    await shot(page, 'owner-light');
    await name.focus();
    await page.keyboard.press('Space');
    // Neither save undoes the other.
    await expect.poll(settings).toEqual({ route_to_contact_owner: true, show_agent_name: true });
    await expect(name).toBeFocused();
    await shot(page, 'name-switch-light');

    await page.setViewportSize(phone);
    await dark(page);
    await owner.scrollIntoViewIfNeeded();
    expect(await fits(page)).toBe(true);
    await shot(page, 'owner-phone-dark');
  });

  test('235: a member chooses the name; a wrong one is refused at the field', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.agent);
    await page.goto('/settings?tab=profile');
    const field = page.getByRole('textbox', { name: profile.customerName, exact: true });
    await expect(field).toHaveValue('');
    await expect(page.locator('#profile-customer-name-hint')).toContainText(profile.customerNameOff);
    await field.fill('Asha 24');
    await page.keyboard.press('Enter');
    await expect(page.locator('#profile-customer-name-error')).toHaveText(profile.customerNameInvalid.replace('{max}', '40'));
    await expect(field).toBeFocused();
    await field.fill('Asha R.');
    await page.getByRole('button', { name: bar.save, exact: true }).click();
    await expect(page.getByText(profile.profileSaved, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: bar.save, exact: true })).toHaveCount(0);
    await shot(page, 'profile-light');
    await page.reload();
    await expect(field).toHaveValue('Asha R.');
    await page.setViewportSize(phone);
    await dark(page);
    await field.scrollIntoViewIfNeeded();
    expect(await fits(page)).toBe(true);
    await shot(page, 'profile-phone-dark');
  });

  test('235: the chat names the sender, counts the name in the limit, and a refused text comes back', async ({ page }) => {
    test.slow();
    await setNames(true, 'Asha');
    const chat = await seedChat();
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    const box = page.getByRole('textbox', { name: en.Inbox.composer.messageLabel, exact: true });
    await expect(page.locator('[data-composer-name]')).toHaveText('Customers see your name: Asha');
    await expect(box).toHaveAttribute('aria-describedby', /sent-name/);
    await expect(page.locator('[data-sent-as]')).toHaveText('Sent as Asha');
    await expect(page.getByText('*Asha*')).toHaveCount(0);
    await shot(page, 'chat-light');

    const sends: unknown[] = [];
    await page.route('**/api/whatsapp/send', (route) => {
      sends.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: { error: 'server words', code: 'text_too_long_with_name', max_length: 4080 } });
    });
    // The name changed somewhere else meanwhile: the server refuses what the page still allows.
    await setNames(true, 'Asha Ramaswamy');
    const long = 'a'.repeat(4085);
    await box.fill(long);
    await expect(page.locator('[data-whatsapp-chars]')).toHaveText('4085/4089');
    await box.press('Enter');
    await expect(page.getByText(en.Api.send.tooLongWithName.replace('{max}', '4080')).first()).toBeVisible();
    await expect(box).toHaveValue(long);
    await expect(box).toBeFocused();
    expect(sends).toHaveLength(1);
    // The new name is known now, and the text is too long for it.
    await expect(page.locator('[data-composer-name]')).toContainText('Asha Ramaswamy');
    await expect(page.locator('[data-whatsapp-chars]')).toHaveText('4085/4079');
    await box.press('Enter');
    await expect(page.getByRole('button', { name: en.Inbox.composer.send, exact: true })).toBeDisabled();
    expect(sends).toHaveLength(1);
    await box.fill('Short');
    // A note is not for the customer.
    await page.getByRole('radio', { name: en.Inbox.composer.tabNote }).or(page.getByRole('tab', { name: en.Inbox.composer.tabNote })).first().click();
    await expect(page.locator('[data-composer-name]')).toHaveCount(0);
  });

  test('235: a refused text waits for its own chat, for the end of a note, and keeps its own quote', async ({ page }) => {
    test.slow();
    await setNames(true, 'Asha');
    const chat = await seedChat();
    const other = await seedChat('Other chat');
    // Meta refused this answer to "hello" for a moment only, so it can be sent again.
    const hello = await withDb(async (db) => {
      const { rows: [first] } = await db.query("SELECT id FROM messages WHERE conversation_id=$1 AND sender_type='customer'", [chat]);
      await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,error_code,reply_to_message_id) VALUES($1,$2,'agent','text','An answer to hello','failed',130429,$3)",
        [fixtures().accountA, chat, first.id]);
      return first.id as string;
    });
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    const box = page.getByRole('textbox', { name: en.Inbox.composer.messageLabel, exact: true });
    const note = page.getByRole('textbox', { name: en.Inbox.composer.noteLabel, exact: true });
    const mode = (name: string) => page.getByRole('radio', { name, exact: true });
    const row = (id: string) => page.locator(`button[data-conversation-id="${id}"]`);
    const quote = page.getByRole('button', { name: en.Inbox.replyQuote.cancelReply });
    await expect(page.locator('[data-composer-name]')).toBeVisible();
    await bannerShown(page);

    // Every send waits until the test lets the refusal go.
    let refuse: () => void = () => {};
    const sent: { content_text: string; reply_to_message_id?: string }[] = [];
    await page.route('**/api/whatsapp/send', async (route) => {
      sent.push(route.request().postDataJSON());
      await new Promise<void>((resolve) => { refuse = resolve; });
      await route.fulfill({ status: 400, json: { error: 'server words', code: 'text_too_long_with_name', max_length: 4080 } });
    });
    const refused = async () => { const answer = page.waitForResponse('**/api/whatsapp/send'); refuse(); await answer; };
    const send = async (at: number) => { await box.press('Enter'); await expect.poll(() => sent.length).toBe(at); };

    // Another chat is open when the refusal comes: that one gets nothing.
    await box.fill('For the first chat');
    await send(1);
    await row(other).click();
    await expect(page.getByRole('heading', { name: `Other chat ${fixtures().runId}` }).first()).toBeVisible();
    await refused();
    await expect(box).toHaveValue('');
    await row(chat).click();
    await expect(box).toHaveValue('For the first chat');

    // A note is being written: it stays a note, and the text comes back after it.
    await send(2);
    await mode(en.Inbox.composer.tabNote).click();
    await expect(note).toBeFocused();
    await refused();
    await expect(note).toHaveValue('');
    await mode(en.Inbox.composer.tabReply).click();
    await expect(box).toHaveValue('For the first chat');
    await box.fill('');

    // "Send again": the quote of that message comes back with it, though the composer has none.
    await expect(quote).toHaveCount(0);
    // The card with the times, open while the pointer is on the message, never covers the button.
    await page.getByText('An answer to hello', { exact: true }).last().hover();
    await expect(page.locator('[data-message-info][aria-hidden="false"]')).toBeVisible();
    await page.getByRole('button', { name: en.Inbox.bubble.failure.retry }).click();
    await expect.poll(() => sent.length).toBe(3);
    expect(sent[2]).toMatchObject({ content_text: 'An answer to hello', reply_to_message_id: hello });
    await refused();
    await expect(box).toHaveValue('An answer to hello');
    await expect(quote).toBeVisible();
  });

  test('235: refused texts survive leaving the chat at once, and two of them both come back', async ({ page }) => {
    test.slow();
    await setNames(true, 'Asha');
    const chat = await seedChat();
    const other = await seedChat('Other chat');
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    const box = page.getByRole('textbox', { name: en.Inbox.composer.messageLabel, exact: true });
    const open = async (id: string, name: string) => {
      await page.locator(`button[data-conversation-id="${id}"]`).click();
      await expect(page.getByRole('heading', { name: `${name} ${fixtures().runId}` }).first()).toBeVisible();
    };
    await expect(page.locator('[data-composer-name]')).toBeVisible();
    await bannerShown(page);
    const waiting: (() => void)[] = [];
    await page.route('**/api/whatsapp/send', async (route) => {
      await new Promise<void>((resolve) => { waiting.push(resolve); });
      await route.fulfill({ status: 400, json: { error: 'server words', code: 'text_too_long_with_name', max_length: 4080 } });
    });
    const send = async (text: string, at: number) => { await box.fill(text); await box.press('Enter'); await expect.poll(() => waiting.length).toBe(at); };

    // Refused just before the member goes to another chat: nobody has touched the text that came back.
    await send('First text', 1);
    waiting[0]();
    await expect(box).toHaveValue('First text');
    await open(other, 'Other chat');
    await expect(box).toHaveValue('');
    await open(chat, 'Name chat');
    await expect(box).toHaveValue('First text');
    // Emptied by the member: it stays away.
    await box.fill('');
    await open(other, 'Other chat');
    await open(chat, 'Name chat');
    await expect(box).toHaveValue('');

    // Two sent one after the other, both refused while the member is away.
    await send('Second text', 2);
    await send('Third text', 3);
    await open(other, 'Other chat');
    for (const at of [1, 2]) {
      const answer = page.waitForEvent('requestfinished', (request) => request.url().includes('/api/whatsapp/send'));
      waiting[at]();
      await answer;
    }
    await expect(box).toHaveValue('');
    await open(chat, 'Name chat');
    await expect(box).toHaveValue('Second text\n\nThird text');
  });

  test('a chat just opened or closed stays so while the address is still changing', async ({ page }) => {
    test.slow();
    const chat = await seedChat();
    const other = await seedChat('Other chat');
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    const box = page.getByRole('textbox', { name: en.Inbox.composer.messageLabel, exact: true });
    const title = (name: string) => page.getByRole('heading', { name: `${name} ${fixtures().runId}` }).first();
    await expect(title('Name chat')).toBeVisible();
    await expect(box).toBeVisible();
    await settled(page);
    // The answer that changes the address waits until the test lets it go.
    // One change of address can take more than one request, so after that all of them pass.
    let holding = true;
    const held: { chat: string | null; go: () => void }[] = [];
    const holds = (id: string | null) => expect.poll(() => held.some((one) => one.chat === id)).toBe(true);
    const release = () => { holding = false; for (const one of held.splice(0)) one.go(); };
    await page.route((url) => url.pathname === '/whatsapp/inbox' && url.searchParams.has('_rsc'), async (route) => {
      if (holding) await new Promise<void>((go) => { held.push({ chat: new URL(route.request().url()).searchParams.get('c'), go }); });
      await route.continue();
    });
    // The list is read again, as when the browser tab comes back into view.
    const reread = async () => {
      const answer = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/inbox/conversations');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await answer;
      await settled(page);
    };

    await page.locator(`button[data-conversation-id="${other}"]`).click();
    await expect(title('Other chat')).toBeVisible();
    await holds(other);
    await box.fill('For the other chat');
    await reread();
    await expect(title('Other chat')).toBeVisible();
    await expect(box).toHaveValue('For the other chat');
    release();
    await expect(page).toHaveURL(new RegExp(`c=${other}`));
    await reread();
    await expect(title('Other chat')).toBeVisible();
    await expect(box).toHaveValue('For the other chat');

    // Closed on a phone: it does not open again.
    await page.setViewportSize(phone);
    holding = true;
    await page.getByRole('button', { name: en.Inbox.messageThread.backToConversations, exact: true }).click();
    await expect(box).toHaveCount(0);
    await holds(null);
    await reread();
    await expect(box).toHaveCount(0);
    release();
    await expect(page).not.toHaveURL(/c=/);
  });

  test('235: at phone width, dark and in Arabic', async ({ page }) => {
    test.slow();
    await setNames(true, 'Asha');
    const chat = await seedChat();
    await page.setViewportSize(phone);
    await login(page, fixtures().users.agent);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    await expect(page.locator('[data-composer-name]')).toBeVisible();
    await expect(page.locator('[data-sent-as]')).toBeVisible();
    await dark(page);
    expect(await fits(page)).toBe(true);
    await shot(page, 'chat-phone-dark');
    // A locale answer still on its way would set the cookie back to English.
    await settled(page);
    await page.route('**/api/account/locale', (route) => route.fulfill({
      json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'ar'] } }));
    await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL(page.url()).origin, httpOnly: true, sameSite: 'Lax' }]);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('[data-composer-name] bdi')).toHaveText('Asha');
    await expect(page.locator('[data-sent-as] bdi')).toHaveText('Asha');
    expect(await fits(page)).toBe(true);
    await shot(page, 'chat-phone-arabic');
    await page.goto('/settings?tab=profile');
    await expect(page.locator('#profile-customer-name')).toHaveValue('Asha');
    expect(await fits(page)).toBe(true);
    await page.locator('#profile-customer-name').scrollIntoViewIfNeeded();
    await shot(page, 'profile-phone-arabic');
  });

  test('236: the in-app alert stays on; email is the member\'s choice', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.agent);
    await page.goto('/settings?tab=notifications');
    const event = en.NotificationEvents.conversation_assigned.label;
    const inApp = page.getByRole('switch', { name: alerts.inAppFor.replace('{event}', event), exact: true });
    const email = page.getByRole('switch', { name: alerts.emailFor.replace('{event}', event), exact: true });
    await expect(inApp).toHaveAttribute('aria-checked', 'true');
    await expect(inApp).toHaveAttribute('aria-disabled', 'true');
    await expect(inApp).toHaveAccessibleDescription(alerts.inAppAlways);
    await expect(email).toHaveAttribute('aria-checked', 'false');
    await email.focus();
    await page.keyboard.press('Space');
    await page.route('**/api/notifications/preferences', (route) => (route.request().method() === 'PUT' ? route.fulfill({ status: 400, json: { error: 'no' } }) : route.fallback()));
    await page.getByRole('button', { name: bar.save, exact: true }).click();
    await expect(page.getByText(alerts.saveFailed)).toBeVisible();
    await expect(email).toHaveAttribute('aria-checked', 'true');
    await page.unroute('**/api/notifications/preferences');
    await page.getByRole('button', { name: bar.save, exact: true }).click();
    const stored = () => withDb(async (db) => (await db.query("SELECT in_app, email FROM notification_preferences WHERE user_id=$1 AND event='conversation_assigned'", [fixtures().users.agent.id])).rows[0]);
    await expect.poll(stored).toMatchObject({ email: true });
    await shot(page, 'alerts-light');
    await page.setViewportSize(phone);
    await dark(page);
    await inApp.scrollIntoViewIfNeeded();
    expect(await fits(page)).toBe(true);
    await shot(page, 'alerts-phone-dark');
  });

  test('202: an invite goes out by email; a wrong address keeps the form; not sent keeps the link', async ({ page }, info) => {
    test.slow();
    const to = `ravi-${fixtures().runId}-${info.retry}@invite.example.invalid`;
    await login(page, fixtures().users.owner);
    await page.goto('/settings?tab=members');
    const openWindow = async () => {
      await page.getByRole('button', { name: en.Settings.members.inviteMember, exact: true }).first().click();
      await expect(page.getByRole('heading', { name: invite.dialogTitle })).toBeVisible();
    };
    const field = page.getByRole('textbox', { name: new RegExp(`^${invite.emailLabel}`) });
    const create = page.getByRole('button', { name: invite.generateLink, exact: true });
    await openWindow();
    await field.fill('ravi@');
    await page.keyboard.press('Tab');
    await create.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#invite-email-error')).toHaveText(invite.emailInvalid);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('ravi@');
    await shot(page, 'invite-invalid-light');
    await field.fill(to);
    await expect(page.locator('#invite-email-error')).toHaveCount(0);
    await create.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-invite-email="sent"]')).toHaveText(`The invite was sent to ${to}.`);
    await shot(page, 'invite-sent-light');
    const mail = await mailTo(to);
    expect(linkIn(mail, `${new URL(page.url()).origin}/join/`)).toMatch(/\/join\/.{20,}/);
    await page.getByRole('button', { name: invite.done, exact: true }).click();
    // Without a label the list names the invite by its address (or a short form of it).
    await expect(page.locator('#team-tab-panel').getByText('@invite.example.invalid')).toBeVisible();

    await page.route('**/api/account/invitations', (route) => (route.request().method() === 'POST'
      ? route.fulfill({ status: 201, json: { url: 'https://app.test/join/kept', expiresInDays: 7, email: { sent: false, code: 'limit' } } }) : route.fallback()));
    await page.setViewportSize(phone);
    // The window starts empty again, without the last link.
    await openWindow();
    await expect(field).toHaveValue('');
    await dark(page);
    await field.fill(to);
    await shot(page, 'invite-phone-dark');
    await create.click();
    await expect(page.locator('[data-invite-email="not-sent"]')).toHaveText(invite.emailLimit);
    await expect(page.locator('input[readonly]')).toHaveValue('https://app.test/join/kept');
    expect(await fits(page)).toBe(true);
    await shot(page, 'invite-not-sent-phone-dark');
  });
});
