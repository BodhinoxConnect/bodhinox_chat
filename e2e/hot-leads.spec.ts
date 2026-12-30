import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { pickOption } from './ui';
import en from '../messages/en.json';

// v3.4-a (AI_HOT_LEADS_ENABLED and ROUTING_V2_ENABLED, on in scripts/e2e-server.cjs): scoring rules, the lead condition of a routing rule,
// the "Hot leads" alert, and the rules that counted beside the chat. No worker runs here: the score and the alert are put in the test
// database. How they come about is tested in src/lib/ai/assess/hot-leads.integration.test.ts.

const rules = en.AiStudio.leadRules, bar = en.SettingsRedesign.saveBar, routing = en.Settings.routingRules, score = en.AiAssessment;
const fill = (text: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((s, [key, value]) => s.replace(`{${key}}`, String(value)), text);
// The first test to open a page also waits for next dev to compile it.
test.describe.configure({ timeout: process.env.CI ? 300_000 : 120_000 });
let shop: Workspace;
let chat: string;

test.beforeAll(async () => {
  shop = await seedWorkspace('hot-leads');
  chat = randomUUID();
  await withDb(async (db) => {
    const { accountId, owner } = shop;
    const contact = randomUUID();
    await db.query('INSERT INTO ai_workspace_settings(account_id,assessment_enabled) VALUES($1,true)', [accountId]);
    await db.query("INSERT INTO contacts(id,account_id,user_id,phone,name) VALUES($1,$2,$3,'919800000055','Hot Lead')", [contact, accountId, owner.id]);
    await db.query(`INSERT INTO conversations(id,account_id,user_id,contact_id,status,last_message_text,last_message_at)
      VALUES($1,$2,$3,$4,'open','We have 5 lakh for this',now())`, [chat, accountId, owner.id, contact]);
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status) VALUES($1,$2,'customer','text','We have 5 lakh for this',$3,'delivered')",
      [accountId, chat, `e2e-${chat}`]);
    await db.query(`INSERT INTO ai_assessments(account_id,contact_id,conversation_id,intent,intent_confidence,lead_score,qualification,rationale,source_message_ids,source,model,prompt_version)
      VALUES($1,$2,$3,'purchase',90,82,$4,'Has a budget and wants to buy.','{}','model','e2e','assess.v2')`,
    [accountId, contact, chat, JSON.stringify({ purchase_intent: true, rules: [{ text: 'mentions a budget', points: 20 }, { text: 'names a date', points: 15 }] })]);
    await db.query(`INSERT INTO notifications(account_id,user_id,type,conversation_id,contact_id,title) VALUES($1,$2,'hot_lead',$3,$4,'A lead is hot')`,
      [accountId, owner.id, chat, contact]);
  });
});
test.afterAll(async () => { if (shop) await removeWorkspaces([shop.accountId], [shop.owner.id]); });

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);

test('an owner writes scoring rules with the keyboard, on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, shop.owner);
  await page.goto('/settings?tab=ai');
  await page.getByRole('button', { name: `${rules.examples.budget} (+10)` }).press('Enter');
  await page.getByRole('button', { name: rules.add, exact: true }).press('Enter');
  const second = page.getByRole('textbox', { name: fill(rules.ruleLabel, { n: 2 }), exact: true });
  await expect(second).toBeFocused();
  await second.fill('ab');
  const save = page.getByRole('region', { name: bar.label }).getByRole('button', { name: bar.save, exact: true });
  await save.press('Enter');
  await expect(second).toBeFocused();
  await expect(second).toHaveAccessibleDescription(fill(rules.tooShort, { min: 3 }));
  await second.fill('asks only for the price');
  await pickOption(page, page.getByRole('combobox', { name: fill(rules.pointsLabel, { n: 2 }) }), '-20');
  await page.getByRole('switch', { name: fill(rules.enabledLabel, { n: 2 }) }).press('Space');
  await noSideScroll(page);
  await save.press('Enter');
  await expect(page.getByText(rules.saved)).toBeVisible();
  await expect(save).toHaveCount(0);
  expect(await withDb(async (db) => (await db.query('SELECT text,points,enabled FROM ai_lead_rules WHERE account_id=$1 ORDER BY position', [shop.accountId])).rows))
    .toEqual([{ text: 'mentions a budget', points: 10, enabled: true }, { text: 'asks only for the price', points: -20, enabled: false }]);
});

test('a routing rule takes the lead condition, and keeps it while the switch is off', async ({ page }) => {
  await login(page, shop.owner);
  const stored = () => withDb(async (db) =>
    (await db.query<{ conditions: unknown; reassign_after_minutes: number | null }>('SELECT conditions,reassign_after_minutes FROM routing_rules WHERE account_id=$1', [shop.accountId])).rows[0]);
  await page.goto('/settings?tab=assignment');
  await page.locator('#routing').getByRole('button', { name: routing.add, exact: true }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: routing.cond.lead, exact: true }).press('Enter');
  await sheet.getByRole('radiogroup', { name: routing.cond.lead }).getByRole('radio', { name: score.temperatureShort.warm }).click();
  await sheet.getByRole('checkbox', { name: 'E2E hot-leads' }).press('Space');
  await expect(sheet.getByRole('status').first()).toContainText(routing.sumLead.warm);
  await sheet.getByRole('button', { name: routing.save, exact: true }).click();
  await expect(sheet).toHaveCount(0);
  expect((await stored()).conditions).toEqual({ lead_temperature: 'warm' });

  // The same page while the server does not offer the condition.
  await page.route('**/api/inbox/routing-rules', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const { rules: list } = await response.json();
    await route.fulfill({ response, json: { rules: list } });
  });
  await page.reload();
  await page.locator('#routing').getByRole('button', { name: en.UiKit.more, exact: true }).click();
  await page.getByRole('menuitem', { name: routing.edit, exact: true }).click();
  await expect(sheet.getByText(routing.leadUnavailable)).toBeVisible();
  await expect(sheet.getByRole('button', { name: fill(routing.removeCondition, { name: routing.cond.lead }) })).toHaveCount(0);
  await sheet.getByRole('button', { name: routing.moreOptions }).click();
  await sheet.getByLabel(routing.reassign).fill('15');
  await sheet.getByRole('button', { name: routing.save, exact: true }).click();
  await expect(sheet).toHaveCount(0);
  expect(await stored()).toEqual({ conditions: { lead_temperature: 'warm' }, reassign_after_minutes: 15 });
});

test('a rule without a lead condition is saved, edited and switched off as before', async ({ page }) => {
  await login(page, shop.owner);
  await withDb((db) => db.query('DELETE FROM routing_rules WHERE account_id=$1', [shop.accountId]));
  await page.goto('/settings?tab=assignment');
  await page.locator('#routing').getByRole('button', { name: routing.add, exact: true }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('checkbox', { name: 'E2E hot-leads' }).press('Space');
  await sheet.getByRole('button', { name: routing.save, exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const rule = page.locator('#routing').getByRole('listitem').filter({ hasText: routing.whoAll });
  await rule.getByRole('button', { name: en.UiKit.more, exact: true }).click();
  await page.getByRole('menuitem', { name: routing.edit, exact: true }).click();
  await sheet.getByRole('button', { name: routing.cond.keywords, exact: true }).click();
  await sheet.getByRole('textbox').first().fill('price');
  await sheet.getByRole('button', { name: routing.save, exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await page.locator('#routing').getByRole('switch').click();
  await expect.poll(() => withDb(async (db) => (await db.query('SELECT conditions,enabled FROM routing_rules WHERE account_id=$1', [shop.accountId])).rows))
    .toEqual([{ conditions: { keywords_any: ['price'] }, enabled: false }]);
});

test('the alert opens the chat, which shows the rules that counted, and has its own notification setting', async ({ page }) => {
  await login(page, shop.owner);
  await page.goto('/notifications');
  await page.locator('[data-support-area="notifications.list"]').getByText('A lead is hot').click();
  await expect(page).toHaveURL(new RegExp(chat));
  await page.locator('.studio-thread-header [data-thread-who]').click();
  const khaga = page.locator('[data-panel-section="khaga"]');
  await khaga.locator('summary').click();
  const counted = khaga.getByRole('region', { name: score.rules });
  await expect(counted.getByRole('listitem')).toHaveText(['mentions a budget+20', 'names a date+15']);
  await expect(counted).toContainText(fill(score.rulesLimited, { points: '+30' }));

  await page.goto('/settings?tab=notifications');
  const event = page.getByRole('row').filter({ hasText: en.NotificationEvents.hot_lead.label });
  // On in the app, off by email until the member chooses.
  await expect(event.getByRole('switch').first()).toBeChecked();
  await expect(event.getByRole('switch').last()).not.toBeChecked();
  await settled(page);
  await noSideScroll(page);
});
