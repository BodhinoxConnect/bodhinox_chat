import { expect, type Locator, type Page } from '@playwright/test';

/** Opens a shared Select (a Base UI combobox) and picks the option with this exact name. */
export async function pickOption(page: Page, select: Locator, name: string | RegExp) {
  await select.click();
  await page.getByRole('option', { name, exact: typeof name === 'string' }).click();
}

/** Answers the in-app confirm (ConfirmDialog) by clicking its button with this name. */
export async function confirmInApp(page: Page, name: string) {
  await page.getByRole('alertdialog').getByRole('button', { name, exact: true }).click();
}

/** Picks tomorrow in a shared date picker (keeping the time it suggests, if it has one); gives back YYYY-MM-DD. */
export async function pickTomorrow(page: Page, label: string) {
  const day = new Date(Date.now() + 86_400_000);
  const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  await page.getByRole('button', { name: new RegExp(`^${label}: `) }).click();
  const cell = page.locator(`[data-iso="${iso}"]`);
  await cell.click();
  const done = page.getByRole('button', { name: 'Done', exact: true });
  if (await done.isVisible()) await done.click();
  // Closed before the next one opens, so its days are never on the page twice.
  await expect(cell).toHaveCount(0);
  return iso;
}
