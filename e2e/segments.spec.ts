import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { pickOption } from './ui';

test.describe('segments and export', () => {
  test('an agent builds a segment, sees its live count and filters contacts by it', async ({ page }) => {
    const { contact, runId } = fixtures();
    await login(page, fixtures().users.agent);
    // Segments live on their own tab (Contacts > Segments) as rows.
    await page.goto('/contacts/segments');
    await page.getByRole('button', { name: 'Add segment' }).first().click();

    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill(`Consent contacts ${runId}`);
    const row = dialog.getByTestId('segment-condition');
    await pickOption(page, row.getByLabel('Field'), 'Name');
    await row.getByLabel('Value').fill(contact.name);
    await expect(dialog.getByTestId('segment-count')).toHaveText(/1 contacts match · 1 can receive marketing/);
    await dialog.getByRole('button', { name: 'Add segment' }).click();
    await expect(dialog).toBeHidden();

    // The row shows the live count; its name opens the People tab filtered by it, shown as a chip.
    const segmentRow = page.locator('[data-segment-row]').filter({ hasText: `Consent contacts ${runId}` });
    await expect(segmentRow.getByText('1', { exact: true })).toBeVisible();
    await segmentRow.getByRole('link', { name: new RegExp(`Consent contacts ${runId}`) }).click();
    await expect(page).toHaveURL(/\/contacts\?segment=/);

    const chips = page.locator('[data-active-filters]');
    await expect(chips).toContainText(`Segment: Consent contacts ${runId}`);
    await expect(page.locator('[data-contact-row]').filter({ hasText: contact.name })).toBeVisible();
    await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Import' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Export segment' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Editing and deleting happen on the Segments tab, from the row's menu.
    await page.goto('/contacts/segments');
    await segmentRow.getByRole('button', { name: `Actions for Consent contacts ${runId}` }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(segmentRow).toHaveCount(0);
  });

  test('a viewer cannot create segments', async ({ page }) => {
    await login(page, fixtures().users.viewer);
    await page.goto('/contacts');
    await expect(page.getByRole('button', { name: /^Filters/ })).toBeVisible();
    await page.goto('/contacts/segments');
    // The app header repeats the page title; the page keeps its own (screen-reader) h1.
    await expect(page.getByRole('main').getByRole('heading', { name: 'Segments', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add segment' })).toHaveCount(0);
  });

  test('an admin exports contacts as CSV', async ({ page }) => {
    await login(page, fixtures().users.admin);
    await page.goto('/contacts');
    const download = page.waitForEvent('download');
    await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Export CSV' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^contacts-\d{4}-\d{2}-\d{2}\.csv$/);
    const csv = fs.readFileSync((await file.path())!, 'utf8');
    expect(csv).toContain('"Name","Phone","Email","Company","Tags"');
    expect(csv).toContain(fixtures().contact.name);
  });
});
