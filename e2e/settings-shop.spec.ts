import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

test.describe('Settings › Shop and the campaign link maker', () => {
  test('store settings open inside Settings, also from old links', async ({ page }) => {
    await login(page, fixtures().users.admin);
    await page.goto('/commerce/settings?section=shipping');
    await expect(page).toHaveURL(/\/settings\?tab=shop-selling&section=shipping$/);
    for (const [tab, name] of [['shop-store', 'Store'], ['shop-selling', 'Selling'], ['shop-customers', 'Customers'], ['shop-other', 'Other']]) {
      await page.goto(`/settings?tab=${tab}`);
      await expect(page.locator('[data-support-area="settings.shop"]').getByRole('heading', { name, exact: true }).first()).toBeVisible();
      // Its row in the side list is scrolled into view, also when rows above it load late.
      await expect(page.locator('[data-settings-rail] [aria-current="page"]')).toBeInViewport({ ratio: 1 });
    }
  });

  test('Add campaign offers the chat link of the workspace’s own number, never a sample one', async ({ page }) => {
    await login(page, fixtures().users.admin);
    let numbers: object[] = [];
    await page.route('**/api/whatsapp/numbers', (route) => route.fulfill({ json: { numbers } }));
    const openMenu = async () => {
      await page.goto('/broadcasts');
      await page.getByRole('button', { name: 'Add campaign' }).first().click();
      await expect(page.getByRole('menuitem', { name: 'From a CSV file' })).toBeVisible();
    };
    await openMenu();
    await expect(page.getByRole('menuitem', { name: 'Chat link and QR code' })).toHaveCount(0);
    numbers = [{ id: 'e2e-number', phone_number_id: '1', display_name: 'E2E shop', display_phone_number: '+1 202 555 0143', is_default: true, removed: false, accessible: true }];
    await openMenu();
    await page.getByRole('menuitem', { name: 'Chat link and QR code' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByTestId('whatsapp-link-card')).toBeVisible();
    await expect(dialog.getByTestId('whatsapp-link-card')).toContainText('12025550143');
    await expect(dialog).not.toContainText('98765');
  });
});
