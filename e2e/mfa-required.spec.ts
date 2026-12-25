// v1.4-q: the owner requires two-step login for everyone; a member whose grace is over may only set it up, does so
// with a code by email, and then reaches the app. scripts/e2e-server.cjs turns the switches on.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { generate } from 'otplib';
import { login } from './fixtures';
import { eventually, mailTo, removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

test.describe('two-step login required for the team', () => {
  let workspace: Workspace, other: Workspace;

  test.beforeAll(async () => {
    workspace = await seedWorkspace('mfa-rule');
    // Its owner is the member here: this spec's person belongs to one workspace only.
    other = await seedWorkspace('mfa-member');
    await withDb(async (db) => {
      await db.query('DELETE FROM accounts WHERE id=$1', [other.accountId]);
      await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [workspace.accountId, other.owner.id]);
      await db.query(`INSERT INTO profiles(id,user_id,full_name,email,account_id,account_role) VALUES($1,$2,'E2E member',$3,$4,'agent')
        ON CONFLICT(user_id) DO UPDATE SET account_id=EXCLUDED.account_id,account_role=EXCLUDED.account_role`, [randomUUID(), other.owner.id, other.owner.email, workspace.accountId]);
    });
  });
  test.afterAll(async () => { await removeWorkspaces([workspace.accountId], [workspace.owner.id, other.owner.id]); });

  test('the owner turns it on, and a member sets up email codes before anything else opens', async ({ page, browser }) => {
    test.setTimeout(180_000);
    // The owner's own second step first: an authenticator.
    await login(page, workspace.owner);
    await page.goto('/mfa');
    await page.locator('#currentPassword').fill(workspace.owner.password);
    await page.getByRole('button', { name: 'Set up authenticator' }).click();
    const secret = (await page.locator('code').textContent())!.trim();
    await page.locator('#code').fill(await generate({ secret }));
    await page.getByRole('button', { name: 'Verify and enable' }).click();
    await page.getByRole('button', { name: 'I saved my recovery codes' }).click();

    await page.goto('/settings?tab=security');
    const rule = page.getByRole('switch', { name: 'Require two-step login for everyone' });
    await expect(rule).not.toBeChecked();
    await rule.click();
    await expect(rule).toBeChecked();
    await eventually(() => withDb(async (db) => (await db.query(
      'SELECT 1 FROM account_security_settings WHERE account_id=$1 AND require_mfa', [workspace.accountId])).rowCount));
    await withDb((db) => db.query("UPDATE account_security_settings SET require_mfa_from=now()-interval '1 minute' WHERE account_id=$1", [workspace.accountId]));

    const context = await browser.newContext();
    try {
      const member = await context.newPage();
      await login(member, other.owner);
      await expect(member).toHaveURL(/\/mfa\?next=/);
      await expect(member.getByText('Your workspace requires two-step login.')).toBeVisible();
      await member.goto('/inbox');
      await expect(member).toHaveURL(/\/mfa\?next=%2Finbox/);
      await member.locator('#currentPassword').fill(other.owner.password);
      await member.getByRole('button', { name: 'Use codes by email' }).click();
      await expect(member.getByText('We emailed you a six-digit code.')).toBeVisible();
      const code = (await mailTo(other.owner.email)).match(/code is (\d{6})/)![1];
      await member.locator('#code').fill(code);
      await member.getByRole('button', { name: 'Verify and enable' }).click();
      await member.getByRole('button', { name: 'I saved my recovery codes' }).click();
      await expect(member).toHaveURL(/\/inbox/);
    } finally {
      await context.close();
    }
  });
});
