import { expect, test } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { confirmInApp } from './ui';

// V1 Contacts screens: the Lists tab (rows, the name opens the People table on ?list=, delete),
// a bulk action from the More menu, and the column picker saved per member on the server.

test.describe('V1 Contacts', () => {
  test('an agent makes a list on the Lists tab, opens it in People, runs a bulk action from More, and deletes it', async ({ page }) => {
    const { contact, runId } = fixtures();
    const name = `V1 list ${runId}`;
    await login(page, fixtures().users.agent);
    await page.goto('/contacts/lists');

    await page.getByRole('button', { name: 'Add list' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill(name);
    await dialog.getByRole('button', { name: 'Create list' }).click();
    await expect(dialog).toBeHidden();

    const card = page.locator('[data-list-row]').filter({ hasText: name });
    await expect(card).toContainText('0');
    await card.getByRole('link', { name: new RegExp(name) }).click();
    await expect(page).toHaveURL(/\/contacts\?list=[0-9a-f-]{36}$/);
    await expect(page.locator('[data-active-filters]')).toContainText(`List: ${name}`);

    // Clear the list view, tick the seeded contact and put it in the list from the bulk bar.
    await page.goto('/contacts');
    await page.getByLabel(`Select ${contact.name}`).click();
    await page.getByRole('button', { name: 'Add to list' }).click();
    await page.getByRole('menuitem', { name }).click();
    await expect(page.getByText(`1 added to ${name}`)).toBeVisible();

    // The secondary actions wait under More actions.
    await page.getByLabel(`Select ${contact.name}`).click();
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Assign owner' }).click();
    await page.getByRole('menuitem', { name: 'No one' }).click();
    await confirmInApp(page, 'Confirm');
    await expect(page.getByText('Done for 1 contact.')).toBeVisible();

    await page.goto('/contacts/lists');
    await expect(card).toContainText('1');
    await card.getByRole('button', { name: `Actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await confirmInApp(page, 'Delete list');
    await expect(card).toHaveCount(0);
  });

  test('a viewer sees list rows without an actions menu', async ({ page }) => {
    await login(page, fixtures().users.viewer);
    await page.goto('/contacts/lists');
    await settled(page);
    await expect(page.getByRole('link', { name: 'Lists' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^Actions for / })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add list' })).toHaveCount(0);
  });

  test('the column choice is saved for the member on the server, not for the browser', async ({ page, browser }) => {
    await login(page, fixtures().users.viewer);
    await page.goto('/contacts');
    const email = page.getByRole('columnheader', { name: 'Email', exact: true });
    await expect(email).toHaveCount(0);

    const saved = page.waitForResponse((r) => r.url().endsWith('/api/account/preferences/contacts-columns') && r.request().method() === 'PUT');
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Columns' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Email' }).click();
    expect((await saved).status()).toBe(200);
    // The submenu, then the menu.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(email).toBeVisible();

    // A fresh browser (no local storage) for the same member still shows it.
    const other = await browser.newContext();
    const again = await other.newPage();
    await login(again, fixtures().users.viewer);
    await again.goto('/contacts');
    await expect(again.getByRole('columnheader', { name: 'Email', exact: true })).toBeVisible();
    await other.close();

    // Another member keeps their own columns.
    const owner = await browser.newContext();
    const ownerPage = await owner.newPage();
    await login(ownerPage, fixtures().users.owner);
    await ownerPage.goto('/contacts');
    await expect(ownerPage.getByRole('columnheader', { name: 'Name' }).first()).toBeVisible();
    await expect(ownerPage.getByRole('columnheader', { name: 'Email', exact: true })).toHaveCount(0);
    await owner.close();

    // Put it back.
    const restored = page.waitForResponse((r) => r.url().endsWith('/api/account/preferences/contacts-columns') && r.request().method() === 'PUT');
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Columns' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Email' }).click();
    expect((await restored).status()).toBe(200);
    await expect(email).toHaveCount(0);
  });
});
