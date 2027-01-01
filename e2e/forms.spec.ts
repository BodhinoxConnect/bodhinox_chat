import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

test('an admin creates and saves a WhatsApp form; publishing needs a connected number', async ({ page }) => {
  const name = `Demo booking ${fixtures().runId}`;
  await login(page, fixtures().users.admin);
  await page.goto('/forms');
  await page.getByRole('button', { name: /Add form|Add your first form/ }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Form name').fill(name);
  await dialog.getByRole('button', { name: 'Add form' }).click();
  await expect(page).toHaveURL(/\/forms\/[0-9a-f-]{36}/);

  await page.getByLabel('Screen title').first().fill('Book a demo');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Form saved.').first()).toBeVisible();

  // The test workspace has no WhatsApp number, so Meta is never called.
  const publish = page.waitForResponse((r) => r.url().endsWith('/publish') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  expect((await publish).status()).toBe(409);

  await page.goto('/forms');
  await expect(page.getByText(name).first()).toBeVisible();
});

test('unsaved alert changes stay when the form itself is saved (backlog 186)', async ({ page }) => {
  // FORM_ALERTS_ENABLED is off on the test server, so the card's own route is answered here.
  let reads = 0;
  await page.route('**/api/whatsapp/forms/*/alerts', (route) => {
    reads += 1;
    return route.fulfill({ json: { alerts: { on: false, ratingField: null, ratingMax: null, fields: [{ id: 'score', label: `Score ${reads}` }] } } });
  });
  await login(page, fixtures().users.admin);
  await page.goto('/forms');
  await page.getByRole('button', { name: /Add form|Add your first form/ }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Form name').fill(`Alerts ${fixtures().runId}`);
  await dialog.getByRole('button', { name: 'Add form' }).click();
  await expect(page).toHaveURL(/\/forms\/[0-9a-f-]{36}/);

  const card = page.getByTestId('form-alerts');
  const toggle = card.getByRole('switch', { name: 'Tell the team about each submission' });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  const before = reads;
  await page.getByLabel('Screen title').first().fill('Rate us');
  await page.getByRole('button', { name: 'Save', exact: true }).first().click();
  await expect(page.getByText('Form saved.').first()).toBeVisible();
  // The saved questions are read again, the change is still there and can be saved.
  await expect.poll(() => reads).toBeGreaterThan(before);
  await card.getByLabel('Low rating alert').click();
  await expect(page.getByRole('option', { name: `Score ${reads}` })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(toggle).toBeChecked();
  await expect(card.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
});

test('a signed-out visitor is sent to login from the forms page', async ({ page }) => {
  await page.goto('/forms');
  await expect(page).toHaveURL(/\/login/);
});
