import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { mirrored, pickOption } from './ui';

// ca3-f the weekly check sheet (VOICE_LINES_ENABLED comes from scripts/e2e-server.cjs): from the Calling agent page to a saved and a corrected check.

let workspace: Workspace;
const calls: string[] = [];
const sql = (text: string, values: unknown[]) => withDb((db) => db.query(text, values));

test.beforeAll(async () => {
  workspace = await seedWorkspace('voice-checks');
  await sql(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES($1, '{"voice_agent":true}'::jsonb, '{"voice_lines":1}'::jsonb, 'e2e voice checks', 'e2e@example.invalid')`, [workspace.accountId]);
  // Seven days ago is always a day of last week.
  for (let i = 0; i < 2; i++) calls.push((await sql(`INSERT INTO voice_calls(account_id,channel,direction,status,livekit_call_id,language,max_call_seconds,started_at,answered_at,ended_at,duration_seconds,provider_confirmed_at,ended_by,end_reason)
    VALUES($1,'pstn','inbound','completed',$2,'en-IN',300,now() - interval '7 days',now() - interval '7 days',now() - interval '7 days',60,now(),'caller','caller_hung_up') RETURNING id`,
  [workspace.accountId, `e2e_${randomUUID()}`])).rows[0].id);
});
test.afterAll(async () => { if (workspace) await removeWorkspaces([workspace.accountId], [workspace.owner.id]); });

const row = (page: Page, id: string) => page.locator(`[data-check-row="${id}"]`);
const count = (page: Page) => page.locator('[data-checked]');

test('a person checks a call of last week with the keyboard, and corrects the check', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, workspace.owner);
  await page.goto('/calling-agent');
  await page.locator('[data-calling-link="check"]').click({ timeout: 60_000 });
  await expect(page).toHaveURL(/\/calling-agent\/check$/, { timeout: 60_000 });
  await expect(count(page)).toHaveText('0 of 2 checked', { timeout: 60_000 });
  const first = row(page, calls[0]), opening = first.getByRole('combobox', { name: 'Did the agent say the name of your business' });
  await expect(first.getByRole('link', { name: 'Open call (new tab)' })).toHaveAttribute('href', `/inbox/calls/ai/${calls[0]}`);

  await first.getByRole('button', { name: 'Check, call of' }).focus();
  await page.keyboard.press('Enter');
  await expect(opening).toBeFocused();
  await first.getByRole('button', { name: 'Save' }).click();
  await expect(first.getByRole('alert')).toHaveCount(7);
  await expect(opening).toBeFocused();
  await pickOption(page, opening, 'Yes, both');
  await pickOption(page, first.getByRole('combobox', { name: 'Did the agent finish' }), 'Yes');
  await first.getByLabel('How many details did the agent have to ask for?').fill('4');
  await first.getByLabel('How many of them did it get?').fill('5');
  await first.getByLabel('How many details were saved').fill('2');
  await first.getByLabel('How many of those are right?').fill('1');
  await pickOption(page, first.getByRole('combobox', { name: 'Did the person ask not to be called again?' }), 'Yes, and the agent confirmed it');
  await first.getByRole('button', { name: 'Save' }).click();
  await expect(first.getByRole('alert')).toHaveText('This cannot be more than the number before it.');
  await expect(first.getByLabel('How many of them did it get?')).toBeFocused();
  await first.getByLabel('How many of them did it get?').fill('3');
  // The answer is lost after the server saved.
  await page.route('**/api/voice/checks/*', async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
  await page.keyboard.press('Enter');
  await expect(count(page)).toHaveText('1 of 2 checked', { timeout: 40_000 });
  await expect(first.getByRole('alert')).toHaveCount(0);
  await expect(first.getByRole('button', { name: 'Correct, call of' })).toBeFocused();

  await page.keyboard.press('Enter');
  const got = first.getByLabel('How many of them did it get?');
  await expect(got).toHaveValue('3');
  await got.fill('2');
  await page.keyboard.press('Enter');
  await expect(first.locator('[data-check-form]')).toHaveCount(0, { timeout: 40_000 });
  expect((await sql('SELECT call_id, opening_ok, task, asked, captured, written, written_right, opt_out, checked_by FROM voice_call_checks WHERE account_id = $1', [workspace.accountId])).rows)
    .toEqual([{ call_id: calls[0], opening_ok: true, task: 'done', asked: 4, captured: 2, written: 2, written_right: 1, opt_out: 'honoured', checked_by: workspace.owner.id }]);
  await page.reload();
  await expect(count(page)).toHaveText('1 of 2 checked', { timeout: 60_000 });
});

test('the sheet mirrors in Arabic on a phone, without sideways scrolling', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, workspace.owner);
  await page.goto('/calling-agent/check');
  await expect(count(page)).toBeVisible({ timeout: 60_000 });
  // Its late requests must not put the language cookie back.
  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);
  await page.goto('/calling-agent/check');
  await row(page, calls[1]).getByRole('button').click({ timeout: 60_000 });
  await expect(row(page, calls[1]).locator('[data-check-form]')).toBeVisible();
  await mirrored(page);
});
