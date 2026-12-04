// The redesigned console end to end: Subscribers opens By owner and lists an owner with their main
// workspace; the workspace page's Plan and features tab unlocks a feature the Free plan locks, with
// a reason; the workspace's own app then reports the feature on (GET /api/account/plan). The admin
// is an active platform_staff super_admin with a verified factor and an MFA-confirmed session, as in
// platform-console.spec.ts; everything is seeded into the isolated test database.
import { expect, test } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

let admin: Workspace;
let free: Workspace;
let staffId = '';

test.beforeAll(async () => {
  test.setTimeout(120_000);
  admin = await seedWorkspace('redesign-admin');
  free = await seedWorkspace('redesign-free');
  await withDb(async (db) => {
    const staff = await db.query<{ id: string }>(
      "INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,'super_admin','e2e-owner@example.invalid') RETURNING id", [admin.owner.email]);
    staffId = staff.rows[0].id;
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'free','active')", [free.accountId]);
  });
});

test.afterAll(async () => {
  await withDb(async (db) => {
    if (staffId) await db.query('DELETE FROM platform_staff WHERE id=$1', [staffId]);
    if (admin) await db.query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [admin.owner.id]);
    if (free) await db.query('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [free.accountId]);
  });
  const all = [admin, free].filter(Boolean);
  await removeWorkspaces(all.map((w) => w.accountId), all.map((w) => w.owner.id));
});

test('a super admin finds an owner and unlocks a feature for a free workspace', async ({ page, browser }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, admin.owner);
  await withDb(async (db) => {
    await db.query("INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at) VALUES($1,'e2e-unused',NOW()) ON CONFLICT (user_id) DO NOTHING", [admin.owner.id]);
    await db.query('UPDATE auth_sessions SET mfa_verified_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [admin.owner.id]);
  });

  // By owner is the default view; search finds the owner by email.
  await page.goto(`/platform/tenants?search=${encodeURIComponent(free.owner.email)}`);
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Subscribers');
  await expect(page.getByRole('radio', { name: 'By owner' })).toHaveAttribute('aria-checked', 'true');
  const ownerRow = page.getByTestId('platform-owner-row').filter({ hasText: free.owner.email });
  await expect(ownerRow).toHaveCount(1);
  // One workspace: shown inline, as the owner's main workspace.
  const line = ownerRow.getByTestId('owner-workspace');
  await expect(line).toContainText(free.name);
  await expect(line).toContainText('Main');
  await expect(line).toContainText('Free');

  // The owner page lists the same workspace and the trial state.
  await ownerRow.getByRole('link', { name: 'E2E redesign-free', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/platform/owners/${free.owner.id}$`));
  await settled(page);
  await expect(page.getByTestId('owner-page-workspaces')).toContainText(free.name);
  await expect(page.getByTestId('owner-trial')).toContainText('No trial used');

  await page.getByTestId('owner-page-workspaces').getByRole('link', { name: free.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/platform/tenants/${free.accountId}$`));
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(free.name);
  await expect(page.getByTestId('workspace-owner')).toContainText(free.owner.email);

  await page.getByTestId('workspace-tabs').getByRole('link', { name: 'Plan and features' }).click();
  await expect(page).toHaveURL(/\?tab=plan$/);
  const broadcasts = page.getByTestId('feature-broadcasts');
  await expect(broadcasts).toContainText('Plan: Off');
  await expect(broadcasts.getByRole('radio', { name: 'Plan default' })).toHaveAttribute('aria-checked', 'true');
  await broadcasts.getByRole('radio', { name: 'Unlocked' }).click();
  await expect(broadcasts).toContainText('Changed');
  await page.getByRole('button', { name: 'Save changes' }).click();

  const dialog = page.getByRole('dialog');
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await dialog.getByLabel('Reason (3 to 500 characters)').fill('e2e: pilot of campaigns for this customer');
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('override-summary')).toContainText('e2e: pilot of campaigns for this customer');
  await expect(page.getByTestId('override-summary').getByRole('status')).toContainText('Saved');
  await expect(broadcasts).toContainText('Set by admin');
  await expect(broadcasts.getByRole('radio', { name: 'Unlocked' })).toHaveAttribute('aria-checked', 'true');

  // The workspace's own app now has the feature.
  const context = await browser.newContext();
  try {
    const member = await context.newPage();
    await login(member, free.owner);
    const response = await member.request.get('/api/account/plan');
    expect(response.ok()).toBe(true);
    const plan = await response.json() as { features: Record<string, boolean>; overridden?: { features: string[] } };
    expect(plan.features.broadcasts).toBe(true);
    expect(plan.overridden?.features).toContain('broadcasts');
  } finally {
    await context.close();
  }
});
