import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

test('an admin starts a template from the library, saves it as a draft, duplicates it and sees its history', async ({ page }, testInfo) => {
  // A retry gets its own name: the first attempt may already have saved this one.
  const name = `order_conf_${fixtures().runId}_${testInfo.retry}`;
  const dialog = page.getByRole('dialog');
  await login(page, fixtures().users.admin);
  await page.goto('/templates');

  // Everything but Add template is in the header's "..." menu.
  await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Start from library' }).click();
  await dialog.getByPlaceholder('Search templates').fill('Order confirmation');
  await dialog.getByRole('button', { name: 'Use the Order confirmation template' }).click();

  // The editor opens prefilled; drafts never reach Meta.
  await expect(dialog.getByPlaceholder('e.g. order_confirmation')).not.toHaveValue('');
  await dialog.getByPlaceholder('e.g. order_confirmation').fill(name);
  await dialog.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // Status is in the Filters panel.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('combobox', { name: 'Filter templates by status' }).click();
  await page.getByRole('option', { name: /Drafts/ }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible();

  // Duplicating opens the copy in the editor; wait for it before closing it.
  // Each card has one "..." menu.
  await page.getByRole('button', { name: `More actions for ${name}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByText(`Draft ${name}_copy created`).first()).toBeVisible();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  await page.getByRole('button', { name: `More actions for ${name}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  await expect(page.getByText('Saved as draft').first()).toBeVisible();
});
