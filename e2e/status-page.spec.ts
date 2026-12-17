// The public status page end to end (v1.4-n): a platform super admin drafts and publishes an incident, a visitor without a
// session reads it as plain text on /status and a member sees it above the app; an update resolves it and the banner goes.
// Emails are covered by the database tests. Seeded straight into the isolated test database (testDatabase refuses any other).
import { expect, test } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

let admin: Workspace;
let staffId = '';
const title = `Slow WhatsApp sends ${Date.now().toString(36)}`;

test.beforeAll(async () => {
  admin = await seedWorkspace('status-admin');
  await withDb(async (db) => {
    const staff = await db.query<{ id: string }>(
      "INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,'super_admin','e2e-owner@example.invalid') RETURNING id", [admin.owner.email]);
    staffId = staff.rows[0].id;
  });
});

test.afterAll(async () => {
  await withDb(async (db) => {
    await db.query('DELETE FROM status_incidents WHERE title=$1', [title]);
    if (staffId) await db.query('DELETE FROM platform_staff WHERE id=$1', [staffId]);
    if (admin) await db.query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [admin.owner.id]);
  });
  if (admin) await removeWorkspaces([admin.accountId], [admin.owner.id]);
});

test('an incident goes from the console to the public page and the banner, then is resolved', async ({ page, browser }) => {
  test.setTimeout(180_000);
  await login(page, admin.owner);
  await withDb(async (db) => {
    await db.query("INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at) VALUES($1,'e2e-unused',NOW()) ON CONFLICT (user_id) DO NOTHING", [admin.owner.id]);
    await db.query('UPDATE auth_sessions SET mfa_verified_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [admin.owner.id]);
  });
  const anonymous = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const visitor = await anonymous.newPage();
  const incident = visitor.getByTestId('status-incident').filter({ hasText: title });

  await page.goto('/platform/status');
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Status page');
  const form = page.getByTestId('status-incident-form');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByRole('checkbox', { name: 'WhatsApp messages' }).click();
  await form.getByLabel('Message', { exact: true }).fill('<b>Sends</b> are slower than usual.');
  await form.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  const row = page.getByTestId('platform-status-incidents').getByRole('row').filter({ hasText: title });

  // A draft is not public.
  await visitor.goto('/status');
  await expect(visitor.getByRole('heading', { level: 1 })).toHaveText('System status');
  await expect(incident).toHaveCount(0);

  await row.getByRole('button', { name: 'Publish' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByText('Incident published.')).toBeVisible();

  await expect(async () => {
    await visitor.goto('/status');
    await expect(incident).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 40_000 });
  await expect(incident).toContainText('<b>Sends</b> are slower than usual.');
  await expect(incident.locator('b')).toHaveCount(0);
  expect(await visitor.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.goto('/contacts');
  await settled(page);
  const banner = page.getByTestId('incident-banner');
  await expect(banner).toContainText(title);
  await expect(banner.getByRole('link')).toHaveAttribute('href', '/status');
  await expect(banner.getByRole('button')).toHaveCount(0);

  await page.goto('/platform/status');
  await settled(page);
  await row.getByRole('button', { name: 'Post update' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Status' }).click();
  await page.getByRole('option', { name: 'Resolved' }).click();
  await dialog.getByLabel('Message', { exact: true }).fill('Sends are back to normal.');
  await dialog.getByRole('button', { name: 'Post', exact: true }).click();
  await expect(page.getByText('Update posted.')).toBeVisible();

  await expect(async () => {
    await visitor.goto('/status');
    await expect(visitor.getByTestId('status-past').getByText(title)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 40_000 });
  await expect(async () => {
    await page.goto('/contacts');
    await settled(page);
    await expect(page.getByTestId('incident-banner').filter({ hasText: title })).toHaveCount(0, { timeout: 2_000 });
  }).toPass({ timeout: 40_000 });
  await anonymous.close();
});
