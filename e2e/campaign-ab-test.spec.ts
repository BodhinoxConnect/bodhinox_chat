import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// v1.4-l A/B test of campaign messages (both switches come from scripts/e2e-server.cjs). The campaign is scheduled for
// tomorrow, so nothing is sent. Templates and contacts are this spec's own and are removed afterwards.

async function db<T>(fn: (client: Awaited<ReturnType<typeof testDatabase>>) => Promise<T>): Promise<T> {
  const client = await testDatabase();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const A = 'abspec_first', B = 'abspec_second', OTHER = 'abspec_utility';
const contacts = () => ['One', 'Two'].map((n) => `AB ${n} ${fixtures().runId}`);

async function cleanUp() {
  await db(async (client) => {
    await client.query('DELETE FROM broadcasts WHERE account_id=$1 AND template_name=ANY($2)', [fixtures().accountA, [A, B, OTHER]]);
    await client.query('DELETE FROM message_templates WHERE account_id=$1 AND name=ANY($2)', [fixtures().accountA, [A, B, OTHER]]);
    await client.query('DELETE FROM contacts WHERE account_id=$1 AND name=ANY($2)', [fixtures().accountA, contacts()]);
  });
}

test.beforeAll(async () => {
  await cleanUp();
  const { accountA, users } = fixtures();
  await db(async (client) => {
    for (const [name, body, category] of [[A, 'First offer {{1}}', 'Marketing'], [B, 'Second offer {{1}}', 'Marketing'], [OTHER, 'Receipt {{1}}', 'Utility']])
      await client.query("INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status) VALUES($1,$2,$3,$4,$5,'en_US','APPROVED')", [accountA, users.owner.id, name, body, category]);
    for (const [i, name] of contacts().entries())
      await client.query('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [accountA, users.owner.id, name, `1628${String(Date.now() + i).slice(-7)}`]);
  });
});
test.afterAll(cleanUp);

const next = (page: Page) => page.getByRole('button', { name: 'Next', exact: true }).click();
const pick = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(name) }).click();
const value = (page: Page) => page.getByPlaceholder('Enter value...');

test('an agent sets up an A/B test, reopens it as a draft, schedules it and reads both versions on the campaign page', async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const name = `AB ${fixtures().runId}${testInfo.retry ? ` r${testInfo.retry}` : ''}`;
  await login(page, fixtures().users.agent);
  await page.goto('/broadcasts/new');

  await page.getByRole('switch', { name: /Test two messages/ }).click();
  await pick(page, A);
  await next(page);
  await page.getByRole('button', { name: /All Contacts/ }).click();
  await next(page);
  await value(page).fill('Alpha');
  await next(page);
  // Version B: a template of another category is refused.
  await pick(page, OTHER);
  await expect(page.getByText('Choose a template of the same category as message A.')).toBeVisible();
  await pick(page, B);
  await next(page);
  await expect(value(page)).toHaveValue('');
  await value(page).fill('Bravo');
  await next(page);
  await page.getByPlaceholder('e.g., Summer Promo').fill(name);
  await page.getByRole('button', { name: 'Save as Draft' }).click();
  await expect(page).toHaveURL(/\/broadcasts$/);

  // The draft holds both versions.
  const draft = await db(async (client) => (await client.query<{ id: string }>(
    "SELECT id FROM broadcasts WHERE account_id=$1 AND name=$2 AND status='draft'", [fixtures().accountA, name])).rows[0].id);
  await page.goto(`/broadcasts/new?from=${draft}&draft=1`);
  await expect(page.getByRole('switch', { name: /Test two messages/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('button', { name: new RegExp(A) })).toHaveAttribute('aria-pressed', 'true');
  await next(page);
  await next(page);
  await expect(value(page)).toHaveValue('Alpha');
  await next(page);
  await expect(page.getByRole('button', { name: new RegExp(B) })).toHaveAttribute('aria-pressed', 'true');
  await next(page);
  await expect(value(page)).toHaveValue('Bravo');

  // Changing version A to a template B cannot be compared with clears version B and its values.
  const back = () => page.getByRole('button', { name: 'Back', exact: true }).click();
  for (let i = 0; i < 4; i++) await back();
  await pick(page, OTHER);
  await pick(page, A);
  await next(page);
  await next(page);
  await value(page).fill('Alpha');
  await next(page);
  await expect(page.getByRole('button', { name: new RegExp(B) })).toHaveAttribute('aria-pressed', 'false');
  await pick(page, B);
  await next(page);
  await expect(value(page)).toHaveValue('');
  await value(page).fill('Bravo');
  await next(page);

  await page.getByText('Schedule for later').click();
  const tomorrow = new Date(Date.now() + 86_400_000);
  const local = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}T10:00`;
  await page.getByLabel('Send at').fill(local);
  await page.getByRole('button', { name: 'Schedule Broadcast' }).click();
  await expect(page.getByRole('dialog')).toContainText(`Half of these people get ${A} and half get ${B}.`);
  await page.getByRole('dialog').getByRole('button', { name: 'Schedule Broadcast' }).click();
  await expect(page).toHaveURL(/\/broadcasts\/[0-9a-f-]{36}$/);

  // Results per version, the message of each version, and who got which in the table and the CSV.
  const results = page.getByTestId('ab-results');
  await expect(results).toContainText(A);
  await expect(results).toContainText(B);
  await expect(page.getByText('First offer Alpha')).toBeVisible();
  await page.getByRole('radio', { name: 'Version B' }).click();
  await expect(page.getByText('Second offer Bravo')).toBeVisible();
  await expect(page.getByText('First offer Alpha')).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: 'Version', exact: true })).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /Export/ }).first().click();
  const lines = fs.readFileSync((await (await download).path())!, 'utf8').trim().split(/\r?\n/);
  expect(lines[0]).toMatch(/Version"?$/);
  const versions = lines.slice(1).map((line) => /"?([AB]?)"?$/.exec(line)?.[1]);
  expect(new Set(versions)).toEqual(new Set(['A', 'B']));

  await page.getByRole('button', { name: 'Cancel campaign' }).click();
  await expect(page.getByText('Cancelled', { exact: true }).first()).toBeVisible();
});
