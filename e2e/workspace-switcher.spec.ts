import { expect, test } from '@playwright/test';
import { login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// The workspace switcher in the top bar's account menu (the workspace name shows inside the open menu): create a second workspace from it, land in
// the new workspace's channel settings, then switch back to the first one through the same menu.
let workspace: Workspace;
const second = `Second shop ${Date.now().toString(36)}`;

test.describe('workspace switcher', () => {
  test.beforeAll(async () => { workspace = await seedWorkspace('switcher'); });
  test.afterAll(async () => {
    // The workspace created in the test belongs to the same owner.
    const created = await withDb(async (db) => (await db.query('SELECT id FROM accounts WHERE owner_user_id=$1', [workspace.owner.id])).rows
      .map((row: { id: string }) => row.id));
    await removeWorkspaces([...new Set([workspace.accountId, ...created])], [workspace.owner.id]);
  });

  test('creates a workspace from the switcher and switches back', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, workspace.owner);
    await page.goto('/dashboard');
    const menu = page.getByTestId('account-menu');
    const openMenu = page.getByRole('menu');
    // The open menu names the current workspace.
    const expectWorkspace = async (name: string) => {
      await menu.click();
      await expect(openMenu).toContainText(name);
      await page.keyboard.press('Escape');
      await expect(openMenu).toHaveCount(0);
    };
    await expectWorkspace(workspace.name);

    // One workspace: no switch list, but "All workspaces" and "Create workspace".
    await menu.click();
    await expect(page.getByRole('menuitem', { name: 'All workspaces' })).toBeVisible();
    await expect(page.getByText('Switch workspace')).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Create workspace' }).click();

    const dialog = page.getByTestId('create-workspace-dialog');
    await expect(dialog).toBeVisible();
    await dialog.locator('#create-workspace-dialog-name').fill(second);
    await dialog.getByRole('button', { name: 'Create workspace' }).click();
    await expect(page).toHaveURL(/\/settings\?tab=channels/, { timeout: 30_000 });
    await expectWorkspace(second);

    // Back to the first workspace through the switcher.
    await menu.click();
    await expect(page.getByText('Switch workspace')).toBeVisible();
    await page.getByRole('menuitem', { name: new RegExp(workspace.name) }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
    await expectWorkspace(workspace.name);

    // The full list shows both, the first one current.
    await page.goto('/workspaces');
    await expect(page.getByTestId('workspace-card')).toHaveCount(2);
    await expect(page.locator('[data-testid="workspace-card"][data-current]')).toContainText(workspace.name);
    await expect(page.getByRole('button', { name: `Open ${second}` })).toBeVisible();
  });
});
