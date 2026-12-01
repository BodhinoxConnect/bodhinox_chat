import { expect, test } from '@playwright/test';
import { login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// Settings › Workspace: the sticky "Unsaved changes" bar must save what is in the form when Save is
// pressed, not what was there at the first keystroke (the bar appears on that keystroke and does
// not re-render while typing continues). The link name follows the typed name.
let workspace: Workspace;

test.describe('settings save bar', () => {
  test.beforeAll(async () => { workspace = await seedWorkspace('settings-save'); });
  test.afterAll(async () => { await removeWorkspaces([workspace.accountId], [workspace.owner.id]); });

  test('saves the whole typed workspace name and the link name that follows it', async ({ page }) => {
    const name = `Bloom Boutique ${Date.now().toString(36)}`;
    await login(page, workspace.owner);
    await page.goto('/settings?tab=workspace');
    const field = page.locator('#workspace-name');
    await expect(field).toBeEnabled();
    await field.click();
    await field.press('ControlOrMeta+a');
    await field.pressSequentially(name);
    const slug = await page.locator('#workspace-slug').inputValue();
    expect(slug).toMatch(/^bloom-boutique-/);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);

    const saved = await withDb(async (db) => (await db.query('SELECT name, slug FROM accounts WHERE id=$1', [workspace.accountId])).rows[0] as { name: string; slug: string });
    expect(saved).toEqual({ name, slug });
  });
});
