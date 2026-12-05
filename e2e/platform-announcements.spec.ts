// Announcements end to end: a platform super admin publishes one from Platform → Announcements
// (with a reason), a member of a workspace sees it as a plain-text banner above the app with an
// https link that opens without referrer or opener, dismisses it and it stays hidden for them,
// and ending it early from the console is recorded. Seeded straight into the isolated test
// database (testDatabase refuses any other).
import { expect, test } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

let admin: Workspace;
let staffId = '';
const title = `Planned maintenance ${Date.now().toString(36)}`;

test.beforeAll(async () => {
  admin = await seedWorkspace('announce-admin');
  await withDb(async (db) => {
    const staff = await db.query<{ id: string }>(
      "INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,'super_admin','e2e-owner@example.invalid') RETURNING id", [admin.owner.email]);
    staffId = staff.rows[0].id;
  });
});

test.afterAll(async () => {
  await withDb(async (db) => {
    // Audit rows are append-only and stay; the announcement and its dismissals go.
    await db.query('DELETE FROM platform_announcements WHERE title=$1', [title]);
    if (staffId) await db.query('DELETE FROM platform_staff WHERE id=$1', [staffId]);
    if (admin) await db.query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [admin.owner.id]);
  });
  if (admin) await removeWorkspaces([admin.accountId], [admin.owner.id]);
});

test('a super admin publishes an announcement and a member sees and dismisses it', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, admin.owner);
  await withDb(async (db) => {
    await db.query("INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at) VALUES($1,'e2e-unused',NOW()) ON CONFLICT (user_id) DO NOTHING", [admin.owner.id]);
    await db.query('UPDATE auth_sessions SET mfa_verified_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [admin.owner.id]);
  });

  await page.goto('/platform/announcements');
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Announcements');
  const form = page.getByTestId('announcement-form');
  await form.getByLabel('Title').fill(title);
  await form.getByLabel('Message (optional)').fill('<b>Sending</b> pauses for ten minutes.');
  await form.getByLabel('Link (optional)').fill('https://status.bodhinox.test/maintenance');
  await form.getByLabel('Reason').fill('e2e: planned database upgrade');
  await form.getByRole('button', { name: 'Publish announcement' }).click();
  await expect(page.getByText('Announcement published.')).toBeVisible();
  await expect(page.getByTestId('platform-announcements')).toContainText(title);

  // The workspace: the banner shows the text as typed and a safe external link.
  await page.goto('/contacts');
  await settled(page);
  const banner = page.getByTestId('announcement-banner').filter({ hasText: title });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('<b>Sending</b> pauses for ten minutes.');
  await expect(banner.locator('b')).toHaveCount(0);
  const link = banner.getByRole('link');
  await expect(link).toHaveAttribute('href', 'https://status.bodhinox.test/maintenance');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(link).toHaveAttribute('target', '_blank');

  await banner.getByRole('button', { name: 'Dismiss announcement' }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(async () => withDb(async (db) => (await db.query(
    'SELECT count(*)::int AS n FROM announcement_dismissals d JOIN platform_announcements a ON a.id=d.announcement_id WHERE a.title=$1 AND d.user_id=$2',
    [title, admin.owner.id])).rows[0].n)).toBe(1);
  await page.reload();
  await settled(page);
  await expect(page.getByTestId('announcement-banner').filter({ hasText: title })).toHaveCount(0);

  // Ending it early from the console is audited.
  await page.goto('/platform/announcements');
  await settled(page);
  const row = page.getByTestId('platform-announcements').getByRole('row').filter({ hasText: title });
  await row.getByRole('button', { name: 'End now' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Reason').fill('e2e: maintenance finished early');
  await dialog.getByRole('button', { name: 'End now' }).click();
  await expect(page.getByText('Announcement ended.')).toBeVisible();
  const actions = await withDb(async (db) => (await db.query<{ action: string }>(
    "SELECT action FROM platform_audit_log WHERE admin_email=$1 AND action LIKE 'announcement.%' ORDER BY created_at", [admin.owner.email])).rows.map((r) => r.action));
  expect(actions).toEqual(['announcement.created', 'announcement.ended']);
});
