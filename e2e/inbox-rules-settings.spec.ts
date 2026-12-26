import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import en from '../messages/en.json';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';
import { confirmInApp, pickOption } from './ui';

// A04: the settings of closing reasons, the closing time in minutes, inbox rules, quiet Instagram messages and topic labels.
// The switches are set in scripts/e2e-server.cjs. A compulsory reason would stop other specs closing chats, so everything this
// one sets is taken back before and after each test.
const reasons = en.inboxSettings.closeReasons;
const rules = en.inboxSettings.rules;
const rule = en.Settings.routingRules;
const quiet = en.inboxSettings.quietMessages;
const time = en.inboxSettings.closeTime;
const labels = en.Inbox.labels;
const fill = (text: string, values: Record<string, string>) => Object.entries(values).reduce((s, [key, value]) => s.replace(`{${key}}`, value), text);

async function withDb<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = await testDatabase();
  try { return await run(db); } finally { await db.end(); }
}
const clear = () => withDb(async (db) => {
  const { accountA } = fixtures();
  await db.query(`UPDATE workspace_inbox_settings SET close_reason_mode='off',auto_resolve_after_minutes=NULL,auto_resolve_after_hours=NULL,instagram_quiet_messages='{}'
    WHERE account_id=$1`, [accountA]);
  await db.query('DELETE FROM inbox_rules WHERE account_id=$1', [accountA]);
  await db.query("DELETE FROM conversation_labels WHERE account_id=$1 AND name LIKE 'A04 %'", [accountA]);
  await db.query('DELETE FROM conversation_close_reasons WHERE account_id=$1', [accountA]);
});
const stored = () => withDb(async (db) => (await db.query(`SELECT close_reason_mode,auto_resolve_after_minutes,auto_resolve_after_hours,instagram_quiet_messages
  FROM workspace_inbox_settings WHERE account_id=$1`, [fixtures().accountA])).rows[0]);
const phoneOf = (n: number, retry: number) => `9175${retry}${n}${String(parseInt(fixtures().runId, 16) % 1e6).padStart(6, '0')}`;
const openCard = async (page: Page, card: string, tab = 'assignment') => {
  await page.goto(`/settings?tab=${tab}`);
  await expect(page.locator(card)).toBeVisible({ timeout: 90_000 });
  return page.locator(card);
};
/** Tab until the wanted element has the focus: nothing here is reached with the mouse. */
const tabTo = async (page: Page, name: string) => {
  for (let i = 0; i < 200; i += 1) {
    if (await page.evaluate((n) => document.activeElement?.getAttribute('aria-label') === n, name)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab never reached ${name}`);
};

test.describe('closing, rules and quiet messages settings', () => {
  test.use({ actionTimeout: 60_000 });
  test.beforeEach(clear);
  test.afterEach(clear);

  test('an admin adds, sorts and requires closing reasons with the keyboard only', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    const card = await openCard(page, '#close-reasons');
    await expect(card.getByRole('radio', { name: new RegExp(reasons.compulsory) })).toBeDisabled();
    await tabTo(page, reasons.name);
    for (const name of ['Sold', 'No answer', 'Spam']) {
      await page.keyboard.type(name);
      await page.keyboard.press('Enter');
      await expect(card.getByRole('listitem').filter({ hasText: name })).toBeVisible();
      // The field is empty and has the focus again, ready for the next one.
      await expect(card.getByRole('textbox', { name: reasons.name })).toBeFocused();
      await expect(card.getByRole('textbox', { name: reasons.name })).toHaveValue('');
    }
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    const up = card.getByRole('button', { name: fill(reasons.moveUp, { name: 'Spam' }) });
    await expect(up).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card.getByRole('listitem')).toHaveText(['Sold', 'Spam', 'No answer']);
    await expect(up).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card.getByRole('listitem')).toHaveText(['Spam', 'Sold', 'No answer']);
    // First in the list: "up" is off, so the focus goes to "down".
    await expect(card.getByRole('button', { name: fill(reasons.moveDown, { name: 'Spam' }) })).toBeFocused();
    await expect(card.getByRole('status')).toHaveText(fill(reasons.moved, { name: 'Spam', position: '1' }));

    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: reasons.rename })).toBeFocused();
    await page.keyboard.press('Enter');
    const field = card.getByRole('textbox', { name: fill(reasons.renameName, { name: 'Spam' }) });
    await expect(field).toBeFocused();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('sold');
    await page.keyboard.press('Enter');
    await expect(page.getByText(reasons.errors.name_taken)).toBeVisible();
    await expect(field).toBeFocused();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('Unwanted');
    await page.keyboard.press('Enter');
    await expect(card.getByRole('listitem')).toHaveText(['Unwanted', 'Sold', 'No answer']);

    const radios = card.getByRole('radio');
    for (let i = 0; i < 20 && !(await radios.first().evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('ArrowDown');
    await expect.poll(async () => (await stored())?.close_reason_mode).toBe('ask');
    await expect(radios.nth(1)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect.poll(async () => (await stored())?.close_reason_mode).toBe('compulsory');
    await expect(card.getByText(reasons.compulsoryHint)).toBeVisible();
  });

  test('a reason is archived and comes back; the last one stays while it is required', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    const card = await openCard(page, '#close-reasons');
    const input = card.getByRole('textbox', { name: reasons.name });
    for (const name of ['Sold', 'No answer']) {
      await input.fill(name);
      await card.getByRole('button', { name: reasons.add, exact: true }).click();
      await expect(card.getByRole('listitem').filter({ hasText: name })).toBeVisible();
    }
    await card.getByRole('radio', { name: new RegExp(reasons.compulsory) }).click();
    await expect.poll(async () => (await stored())?.close_reason_mode).toBe('compulsory');
    const archive = async (name: string) => {
      await card.getByRole('button', { name: fill(reasons.more, { name }) }).click();
      await page.getByRole('menuitem', { name: reasons.archive }).click();
    };
    await archive('Sold');
    await expect(card.getByRole('listitem')).toHaveText(['No answer']);
    await archive('No answer');
    await expect(page.getByText(reasons.errors.last_reason)).toBeVisible();
    await card.getByRole('button', { name: fill(reasons.archived, { count: '1' }) }).click();
    await card.getByRole('button', { name: fill(reasons.restoreName, { name: 'Sold' }) }).click();
    await expect(card.getByRole('listitem')).toHaveText(['No answer', 'Sold']);
  });

  test('quiet chats close after minutes; empty turns it off', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    await openCard(page, '[data-testid="working-hours"]', 'inbox');
    const field = page.getByLabel(time.label);
    const save = page.getByRole('button', { name: en.SettingsRedesign.saveBar.save, exact: true });
    await pickOption(page, page.getByRole('combobox', { name: time.unit }), time.minutes);
    await field.fill('5');
    await expect(page.getByRole('alert').filter({ hasText: time.invalid })).toBeVisible();
    await field.fill('45');
    await save.click();
    await expect.poll(stored).toMatchObject({ auto_resolve_after_minutes: 45, auto_resolve_after_hours: 1 });
    await page.reload();
    await expect(field).toHaveValue('45', { timeout: 90_000 });
    await field.fill('');
    await save.click();
    await expect.poll(stored).toMatchObject({ auto_resolve_after_minutes: null, auto_resolve_after_hours: null });
  });

  test('a rule is made with a new topic label, turned on, sorted and deleted; ignoring needs a sender', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    const card = await openCard(page, '#inbox-rules');
    await card.getByRole('button', { name: rule.add }).click();
    const sheet = page.getByRole('dialog', { name: rule.addTitle });
    await sheet.getByRole('button', { name: rule.cond.keywords }).click();
    await sheet.getByLabel(rule.cond.keywords, { exact: true }).fill('refund');
    const save = sheet.getByRole('button', { name: rule.save, exact: true });
    await expect(save).toBeDisabled();
    await sheet.getByRole('button', { name: rules.newLabel }).click();
    const labelWindow = page.getByRole('dialog', { name: rules.newLabel });
    // Closed, the focus is back in the form, not behind it.
    await expect(labelWindow.getByRole('textbox', { name: labels.name })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet.getByRole('button', { name: rules.newLabel })).toBeFocused();
    await page.keyboard.press('Enter');
    await labelWindow.getByRole('textbox', { name: labels.name }).fill('A04 Refund');
    await labelWindow.getByRole('switch', { name: labels.topic }).click();
    await labelWindow.getByRole('button', { name: labels.add }).click();
    await expect(labelWindow).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: rules.newLabel })).toBeFocused();
    await expect(sheet.getByRole('status').first()).toHaveText(`${rules.messages} · mention refund → ${fill(rules.labelSummary, { name: 'A04 Refund' })}`);
    await expect(sheet.getByText(rules.labelNote)).toBeVisible();
    await sheet.getByLabel(rule.nameOptional).fill('Refunds');
    await save.click();
    const first = card.getByRole('switch', { name: fill(rule.enabledLabel, { name: 'Refunds' }) });
    await expect(first).not.toBeChecked();
    await first.click();
    await expect(first).toBeChecked();
    await expect.poll(() => withDb(async (db) => (await db.query('SELECT enabled FROM inbox_rules WHERE account_id=$1', [fixtures().accountA])).rows)).toEqual([{ enabled: true }]);
    expect(await withDb(async (db) => (await db.query("SELECT is_topic FROM conversation_labels WHERE account_id=$1 AND name='A04 Refund'", [fixtures().accountA])).rows)).toEqual([{ is_topic: true }]);

    await card.getByRole('button', { name: rule.add }).click();
    await sheet.getByRole('radio', { name: rules.ignore }).or(sheet.getByRole('button', { name: rules.ignore })).or(sheet.getByRole('tab', { name: rules.ignore })).first().click();
    await expect(sheet.getByText('Ignoring needs a contact tag')).toBeVisible();
    await expect(sheet.getByText('Ignored chats are under Archived')).toBeVisible();
    await expect(save).toBeDisabled();
    await sheet.getByRole('button', { name: rule.addField }).click();
    await sheet.getByRole('textbox', { name: rule.fieldValue }).fill('Pune');
    await sheet.getByLabel(rule.nameOptional).fill('Suppliers');
    await save.click();
    await expect(card.getByRole('listitem')).toHaveCount(2);
    await card.getByRole('button', { name: fill(rules.more, { name: 'Suppliers' }) }).click();
    await page.getByRole('menuitem', { name: rule.moveUp }).click();
    await expect(card.getByRole('listitem').first()).toContainText('1. Suppliers');
    // A changed rule stays on.
    await card.getByRole('button', { name: fill(rules.more, { name: 'Refunds' }) }).click();
    await page.getByRole('menuitem', { name: rule.edit }).click();
    await page.getByRole('dialog', { name: rule.editTitle }).getByLabel(rule.nameOptional).fill('Money back');
    await page.getByRole('dialog', { name: rule.editTitle }).getByRole('button', { name: rule.save, exact: true }).click();
    await expect(card.getByRole('switch', { name: fill(rule.enabledLabel, { name: 'Money back' }) })).toBeChecked();
    await card.getByRole('button', { name: fill(rules.more, { name: 'Suppliers' }) }).click();
    await page.getByRole('menuitem', { name: rule.delete }).click();
    await confirmInApp(page, rule.delete);
    await expect(card.getByRole('listitem')).toHaveCount(1);
    await expect(card.getByRole('button', { name: rule.add })).toBeFocused();
  });

  test('a rule whose tag or field is gone says so; editing starts from the rule as it is now', async ({ page }) => {
    test.slow();
    const { accountA } = fixtures();
    const add = (name: string, position: number, conditions: unknown) => withDb((db) => db.query(
      "INSERT INTO inbox_rules(account_id,name,position,enabled,conditions,result,label_id) VALUES($1,$2,$3,true,$4,'label',(SELECT id FROM conversation_labels WHERE account_id=$1 AND name='A04 Gone'))",
      [accountA, name, position, JSON.stringify(conditions)]));
    await withDb((db) => db.query("INSERT INTO conversation_labels(account_id,name,color) VALUES($1,'A04 Gone','red')", [accountA]));
    await add('Old tag', 0, { tags_any: [randomUUID()] });
    await add('Old field', 1, { contact_fields: [{ custom_field_id: randomUUID(), op: 'is_set' }] });
    await add('Fine', 2, { keywords_any: ['refund'], contact_fields: [{ field: 'city', op: 'is_set' }] });
    await login(page, fixtures().users.admin);
    const card = await openCard(page, '#inbox-rules');
    const item = (name: string) => card.getByRole('listitem').filter({ hasText: name });
    await expect(item('Old tag')).toContainText(rules.errors.unknown_tag);
    await expect(item('Old field')).toContainText(rules.errors.unknown_field);
    await expect(card.locator('[data-rule-gone]')).toHaveCount(2);

    // Another admin renames one and deletes the other.
    await withDb(async (db) => {
      await db.query("UPDATE inbox_rules SET name='Renamed' WHERE account_id=$1 AND name='Fine'", [accountA]);
      await db.query("DELETE FROM inbox_rules WHERE account_id=$1 AND name='Old field'", [accountA]);
    });
    const edit = async (name: string) => {
      await card.getByRole('button', { name: fill(rules.more, { name }) }).click();
      await page.getByRole('menuitem', { name: rule.edit }).click();
    };
    await edit('Fine');
    const sheet = page.getByRole('dialog', { name: rule.editTitle });
    await expect(sheet.getByLabel(rule.nameOptional)).toHaveValue('Renamed');
    await sheet.getByRole('button', { name: rule.cancel, exact: true }).click();
    await expect(card.getByRole('listitem')).toHaveCount(2);
    await withDb((db) => db.query("DELETE FROM inbox_rules WHERE account_id=$1 AND name='Renamed'", [accountA]));
    await edit('Renamed');
    await expect(page.getByText(rules.errors.not_found)).toBeVisible();
    await expect(sheet).toHaveCount(0);

    // Tags that could not be read say nothing about the rule.
    await page.route('**/api/crm/tags?*', (route) => route.fulfill({ status: 500, json: { data: null, error: { message: 'no', code: 'DATABASE_ERROR' } } }));
    await openCard(page, '#inbox-rules');
    await expect(item('Old tag')).toBeVisible();
    await expect(card.locator('[data-rule-gone]')).toHaveCount(0);
  });

  test('asking without a reason in use says that one is needed', async ({ page }) => {
    await login(page, fixtures().users.admin);
    const card = await openCard(page, '#close-reasons');
    const choice = card.locator('label').filter({ hasText: reasons.ask });
    await expect(choice).not.toContainText(reasons.errors.close_reason_needed);
    await card.getByRole('radio', { name: new RegExp(reasons.ask) }).click();
    await expect(choice).toContainText(reasons.errors.close_reason_needed);
    await card.getByRole('textbox', { name: reasons.name }).fill('Sold');
    await card.getByRole('button', { name: reasons.add, exact: true }).click();
    await expect(card.getByRole('listitem')).toHaveText(['Sold']);
    await expect(choice).not.toContainText(reasons.errors.close_reason_needed);
  });

  test('quiet kinds are off at first and kept by a card opened earlier', async ({ page, context }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    const older = await context.newPage();
    await openCard(older, '[data-testid="working-hours"]', 'inbox');
    const card = await openCard(page, '#quiet-messages');
    for (const kind of [quiet.story_mention, quiet.story_emoji, quiet.shared_post]) await expect(card.getByRole('switch', { name: kind })).not.toBeChecked();
    await card.getByRole('switch', { name: quiet.story_emoji }).click();
    await expect(card.getByRole('switch', { name: quiet.story_emoji })).toBeEnabled();
    await card.getByRole('switch', { name: quiet.story_mention }).click();
    await expect.poll(async () => (await stored())?.instagram_quiet_messages).toEqual(['story_mention', 'story_emoji']);
    await older.getByLabel(time.label).fill('3');
    await older.getByRole('button', { name: en.SettingsRedesign.saveBar.save, exact: true }).click();
    await expect.poll(stored).toMatchObject({ auto_resolve_after_hours: 3, instagram_quiet_messages: ['story_mention', 'story_emoji'] });
  });

  test('a topic label replaces the chat\'s other topic at once', async ({ page }) => {
    test.slow();
    const { accountA, users } = fixtures();
    const chat = await withDb(async (db) => {
      const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
      const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [accountA, users.owner.id, 'Topic Tara', phoneOf(1, test.info().retry)]);
      const id = await one("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','hello',now())", [accountA, users.owner.id, contact]);
      await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hello')", [accountA, id]);
      const old = await one("INSERT INTO conversation_labels(account_id,name,color,is_topic) VALUES($1,'A04 Delivery','blue',true)", [accountA]);
      await db.query("INSERT INTO conversation_labels(account_id,name,color) VALUES($1,'A04 Payment','red')", [accountA]);
      await db.query('INSERT INTO conversation_label_links(account_id,conversation_id,label_id) VALUES($1,$2,$3)', [accountA, id, old]);
      return id;
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    await login(page, users.admin);
    await page.goto(`/whatsapp/inbox?c=${chat}`);
    const panel = page.locator('[data-support-area="inbox.contact-sidebar.labels"]');
    await panel.getByRole('button', { name: labels.add }).first().click({ timeout: 90_000 });
    await panel.getByRole('button', { name: labels.manage }).click();
    await panel.getByRole('switch', { name: fill(labels.topicSwitch, { name: 'A04 Payment' }) }).click();
    const pick = (name: string) => panel.getByRole('button', { name: new RegExp(`^${name}`) });
    await expect(pick('A04 Payment')).toContainText(labels.topic);
    await expect(pick('A04 Delivery')).toHaveAttribute('aria-pressed', 'true');
    await pick('A04 Payment').click();
    await expect(pick('A04 Payment')).toHaveAttribute('aria-pressed', 'true');
    await expect(pick('A04 Delivery')).toHaveAttribute('aria-pressed', 'false');
    const field = panel.getByRole('textbox', { name: labels.name });
    await field.fill('A04 Other');
    await field.press('Enter');
    await expect(pick('A04 Other')).toHaveAttribute('aria-pressed', 'true');
    await expect(field).toBeFocused();

    // The very first label can be a topic at once.
    await page.route(/\/api\/inbox\/labels(\?|$)/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: { labels: [], links: [] } }) : route.continue()));
    await page.reload();
    await panel.getByRole('button', { name: labels.add }).first().click({ timeout: 90_000 });
    await panel.getByRole('button', { name: labels.manage }).click();
    await panel.getByRole('switch', { name: labels.topicNew }).click();
    await field.fill('A04 First');
    await field.press('Enter');
    await expect.poll(() => withDb(async (db) => (await db.query("SELECT is_topic FROM conversation_labels WHERE account_id=$1 AND name='A04 First'", [accountA])).rows)).toEqual([{ is_topic: true }]);
  });

  test('an agent reads the cards and cannot change them', async ({ page }) => {
    await login(page, fixtures().users.agent);
    const card = await openCard(page, '#close-reasons');
    await expect(card.getByRole('radio').first()).toBeDisabled();
    await expect(card.getByRole('textbox')).toHaveCount(0);
    await expect(page.locator('#quiet-messages').getByRole('switch').first()).toBeDisabled();
    await expect(page.locator('#inbox-rules').getByText(rules.adminsOnly)).toBeVisible();
    await expect(page.locator('#inbox-rules').getByRole('button', { name: rule.add })).toHaveCount(0);
  });

  test('settings search finds the cards; without the features nothing of them shows', async ({ page }) => {
    test.slow();
    await login(page, fixtures().users.admin);
    await openCard(page, '#close-reasons');
    const search = page.getByRole('combobox', { name: en.SettingsSearch.label });
    await search.fill(reasons.title);
    await expect(page.getByRole('option', { name: reasons.title })).toBeVisible();

    // What the server answers with both switches off: the keys are absent.
    await page.route('**/api/inbox/settings', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      delete body.close_tools_available;
      delete body.inbox_rules_available;
      for (const key of ['auto_resolve_after_minutes', 'close_reason_mode', 'instagram_quiet_messages']) delete body.settings[key];
      await route.fulfill({ response, json: body });
    });
    await page.goto('/settings?tab=assignment');
    await expect(page.locator('#routing')).toBeVisible({ timeout: 90_000 });
    await expect(page.locator('#automation-pause').getByRole('radio').or(page.locator('#automation-pause').getByRole('combobox')).first()).toBeVisible();
    for (const id of ['#close-reasons', '#inbox-rules', '#quiet-messages']) await expect(page.locator(id)).toHaveCount(0);
    await search.fill(quiet.title);
    await expect(page.getByRole('option', { name: quiet.title })).toHaveCount(0);
    await page.goto('/settings?tab=inbox');
    await expect(page.getByLabel(en.Settings.workingHours.autoResolveLabel)).toBeVisible({ timeout: 90_000 });
    await expect(page.getByRole('combobox', { name: time.unit })).toHaveCount(0);
  });
});
