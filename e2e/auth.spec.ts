import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb } from './journeys';

test.describe('authentication', () => {
  test('a signed-out visitor is sent to login from a protected page', async ({ page }) => {
    await page.goto('/inbox');
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator('#email')).toBeVisible();
  });

  test('a wrong password is rejected and stays on login', async ({ page }) => {
    const { owner } = fixtures().users;
    await page.goto('/login');
    await page.locator('#email').fill(owner.email);
    await page.locator('#password').fill(`${owner.password}x`);
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(/invalid email or password/i)).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
  });

  test('a verified member signs in and reaches the dashboard', async ({ page }) => {
    await login(page, fixtures().users.agent);
    await expect(page).toHaveURL(/\/dashboard/);
  });

  test('a slow session answer keeps the member on the page they opened', async ({ page }) => {
    await login(page, fixtures().users.agent);
    // Longer than the 3 seconds after which the app used to take a member for signed out.
    await page.route('**/api/auth/session', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      await route.continue().catch(() => undefined);
    });
    await page.goto('/contacts');
    // Listen only from here: Home updates its own address once more while it settles after sign-in. A
    // redirect before this line is caught too, because the Contacts heading would never show.
    const left: string[] = [];
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame() && !frame.url().includes('/contacts')) left.push(frame.url()); });
    await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
    expect(left).toEqual([]);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('the code field appears only after the server asks for it, for a member with two-step sign-in', async ({ page }) => {
    const workspace = await seedWorkspace('mfa-login');
    try {
      // The suite signs in more often than the real limit allows (as login() does), then a verified
      // factor (its secret is never used: no code is sent here).
      await withDb((db) => db.query('DELETE FROM auth_rate_limits'));
      await withDb((db) => db.query("INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at) VALUES($1,'e2e-unused',NOW())", [workspace.owner.id]));
      await page.goto('/login');
      await expect(page.locator('#mfaCode')).toHaveCount(0);
      await page.locator('#email').fill(workspace.owner.email);
      await page.locator('#password').fill(workspace.owner.password);
      await page.locator('button[type="submit"]').click();
      // No error on the first answer: the field shows instead, and the page stays on login.
      await expect(page.locator('#mfaCode')).toBeVisible();
      await expect(page.getByText('Authenticator or recovery code')).toBeVisible();
      await expect(page.getByText('Enter your authenticator or recovery code')).toHaveCount(0);
      await expect(page).toHaveURL(/\/login/);
    } finally {
      await withDb((db) => db.query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [workspace.owner.id]));
      await removeWorkspaces([workspace.accountId], [workspace.owner.id]);
    }
  });
});
