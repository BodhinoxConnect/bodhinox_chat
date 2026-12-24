import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { confirmInApp } from './ui';

test.describe('static lists, tag categories and workspace attributes', () => {
  test('an agent creates a list, adds and removes a contact, and deletes the list', async ({ page }) => {
    const { contact, runId } = fixtures();
    await login(page, fixtures().users.agent);
    await page.goto('/contacts');

    await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Add list' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill(`Event ${runId}`);
    await dialog.getByRole('button', { name: 'Create list' }).click();
    await expect(dialog).toBeHidden();

    const chips = page.locator('[data-active-filters]');
    await expect(chips).toContainText(`List: Event ${runId}`);
    await expect(page.getByText('No contacts match')).toBeVisible();

    // Add the seeded contact from the full contact view (the chip's X clears the list).
    await chips.getByRole('button', { name: `Clear: List: Event ${runId}` }).click();
    await page.getByLabel(`Select ${contact.name}`).click();
    await page.getByRole('button', { name: 'Add to list' }).click();
    await page.getByRole('menuitem', { name: `Event ${runId}` }).click();
    await expect(page.getByText(`1 added to Event ${runId}`)).toBeVisible();

    // Open the list again from the Filters panel.
    await page.getByRole('button', { name: /^Filters/ }).click();
    await page.getByRole('button', { name: 'List', exact: true }).click();
    await page.getByRole('button', { name: `Event ${runId} (1)` }).click();
    await expect(page.locator('[data-contact-row]').filter({ hasText: contact.name })).toBeVisible();
    await page.getByLabel(`Select ${contact.name}`).click();
    await page.getByRole('button', { name: 'Remove from list' }).click();
    await expect(page.locator('[data-contact-row]').filter({ hasText: contact.name })).toHaveCount(0);

    // Deleting a list happens on the Lists tab, from the row's menu.
    await page.goto('/contacts/lists');
    const listRow = page.locator('[data-list-row]').filter({ hasText: `Event ${runId}` });
    await listRow.getByRole('button', { name: `Actions for Event ${runId}` }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await confirmInApp(page, 'Delete list');
    await expect(listRow).toHaveCount(0);
  });

  test('an admin saves a secret workspace attribute that is never shown again', async ({ page }) => {
    const key = `e2e_${fixtures().runId.replace(/[^a-z0-9]/gi, '').toLowerCase()}`.slice(0, 40);
    await login(page, fixtures().users.admin);
    // Workspace attributes moved from Fields & tags to Settings › API & webhooks.
    await page.goto('/settings?tab=api');

    await page.getByRole('button', { name: 'Add attribute' }).click();
    await page.getByLabel('Key', { exact: true }).fill(key);
    await page.getByLabel('Value', { exact: true }).fill('top-secret-value');
    await page.getByText('Secret', { exact: true }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    const row = page.locator('li').filter({ hasText: `{{workspace.${key}}}` });
    await expect(row.getByText('Hidden')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('top-secret-value');

    // Delete sits in the row's more menu (named after the attribute key).
    await row.getByRole('button', { name: key, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await expect(row).toHaveCount(0);
  });

  test('an agent does not see the workspace attributes card', async ({ page }) => {
    await login(page, fixtures().users.agent);
    await page.goto('/settings?tab=api');
    await expect(page.getByText('Workspace attributes')).toHaveCount(0);
  });
});

test('an admin sees the workspace plan and usage', async ({ page }) => {
  await login(page, fixtures().users.admin);
  await page.goto('/settings?tab=plan');
  await expect(page.getByTestId('plan-name')).toHaveText('Enterprise');
  await page.getByText('See all limits').click();
  await expect(page.getByText('Saved segments')).toBeVisible();
  await page.getByRole('button', { name: "What's included" }).click();
  await expect(page.getByText('Scheduled campaigns')).toBeVisible();
});
