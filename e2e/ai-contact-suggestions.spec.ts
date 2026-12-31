import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';

// v3.4-b: "Suggested by AI from a call" on the contact page and in the inbox's contact panel. The two routes are answered here:
// what they do on the server is tested in src/lib/ai/call-details.integration.test.ts.
const t = en.Contacts.aiSuggestions;
const item = (id: string, field: string, current: string | null, value: string) => ({ id, field, field_name: field.startsWith('custom:') ? 'Plan' : null,
  current, value, call_id: '00000000-0000-4000-8000-000000000001', call_started_at: '2027-01-04T10:00:00Z', created_at: '2027-01-04T10:05:00Z' });
type Item = ReturnType<typeof item>;

/** Answers the list from `waiting`, and each decision by taking it off the list, or with `refuse` once. */
async function answer(page: Page, waiting: Item[]) {
  const state = { waiting, refuse: null as null | { code: string; then: Item[] }, sent: [] as { id: string; body: unknown }[] };
  await page.route(/\/api\/contacts\/[^/]+\/ai-suggestions(\/[^/?]+)?$/, async (route) => {
    const id = /ai-suggestions\/([^/]+)$/.exec(route.request().url())?.[1];
    if (!id) return route.fulfill({ json: { suggestions: state.waiting, can_decide: true } });
    const body = route.request().postDataJSON() as { action: string };
    state.sent.push({ id, body });
    if (state.refuse) {
      const { code, then } = state.refuse;
      Object.assign(state, { refuse: null, waiting: then });
      return route.fulfill({ status: 409, json: { error: code, code } });
    }
    state.waiting = state.waiting.filter((x) => x.id !== id);
    return route.fulfill({ json: { status: body.action === 'use' ? 'used' : 'dismissed' } });
  });
  return state;
}
const card = (page: Page) => page.getByTestId('ai-suggestions');

test('on the contact page a suggestion is used and one dismissed, by keyboard, on a phone in the dark', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixtures().users.agent);
  await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
  const state = await answer(page, [item('s1', 'company', 'Old Traders', 'New Traders'), item('s2', 'custom:x', null, 'a-very-long-heard-value-without-a-single-space-'.repeat(4))]);
  await page.goto(`/contacts/${fixtures().contact.id}`);
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  await expect(card(page).getByRole('heading', { name: t.title })).toBeVisible();
  await expect(card(page).getByText('Old Traders')).toBeVisible();
  await expect(card(page).getByText(t.empty, { exact: true })).toBeVisible();
  await settled(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  await card(page).getByRole('button', { name: 'Use the suggestion for Company' }).focus();
  await page.keyboard.press('Enter');
  await expect(card(page).getByRole('listitem')).toHaveCount(1);
  await expect(card(page).getByRole('status')).toHaveText(t.used);
  // The focus goes on to the suggestion that is left, then to its first button.
  await expect(card(page).getByRole('listitem')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(card(page).getByRole('button', { name: 'Dismiss the suggestion for Plan' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card(page).getByRole('heading', { name: t.title })).toHaveCount(0);
  await expect(card(page)).toBeFocused();
  expect(state.sent).toEqual([{ id: 's1', body: { action: 'use', current: 'Old Traders' } }, { id: 's2', body: { action: 'dismiss' } }]);
});

test('in the inbox panel a value that changed meanwhile is shown before it can be replaced', async ({ page }) => {
  const { accountA, contact, users } = fixtures();
  const db = await testDatabase();
  let chat: string;
  try {
    const found = await db.query<{ id: string }>('SELECT id FROM conversations WHERE account_id=$1 AND contact_id=$2 ORDER BY created_at LIMIT 1', [accountA, contact.id]);
    chat = found.rows[0]?.id ?? (await db.query<{ id: string }>(
      "INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at) VALUES($1,$2,$3,'open','Suggestion check',NOW()) RETURNING id",
      [accountA, users.owner.id, contact.id])).rows[0].id;
  } finally {
    await db.end();
  }
  await login(page, users.agent);
  const state = await answer(page, [item('s1', 'company', 'Old Traders', 'New Traders')]);
  state.refuse = { code: 'changed', then: [item('s1', 'company', 'Typed Traders', 'New Traders')] };
  await page.goto(`/whatsapp/inbox?c=${chat}`);
  await page.locator('.studio-thread-header [data-thread-who]').click();
  const use = card(page).getByRole('button', { name: 'Use the suggestion for Company' });
  await use.click();
  await expect(card(page).getByText(t.errors.changed)).toBeVisible();
  await expect(card(page).getByText('Typed Traders')).toBeVisible();
  await use.click();
  await expect(card(page).getByRole('heading', { name: t.title })).toHaveCount(0);
  expect(state.sent.map((x) => x.body)).toEqual([{ action: 'use', current: 'Old Traders' }, { action: 'use', current: 'Typed Traders' }]);
});
