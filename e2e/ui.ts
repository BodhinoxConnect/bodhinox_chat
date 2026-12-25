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

const KEY_PATH = /^[A-Z][A-Za-z]+\.[a-zA-Z]/;

/** The page is Arabic, right to left, in the Arabic font, without sideways scrolling or a message key in a heading. */
export async function mirrored(page: Page) {
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', 'ar');
  await expect(html).toHaveAttribute('dir', 'rtl');
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(/Arabic/i);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling').toBe(true);
  for (const heading of await page.getByRole('heading').allInnerTexts()) expect(heading).not.toMatch(KEY_PATH);
}

/**
 * Picks tomorrow in a shared date picker (keeping the time it suggests, if it has one); gives back YYYY-MM-DD. Tomorrow in
 * the test workspace's time zone: the machine's own day is behind it from midnight to 5:30 in India.
 */
export async function pickTomorrow(page: Page, label: string) {
  const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(Date.now() + 86_400_000);
  await page.getByRole('button', { name: new RegExp(`^${label}: `) }).click();
  const cell = page.locator(`[data-iso="${iso}"]`);
  await cell.click();
  const done = page.getByRole('button', { name: 'Done', exact: true });
  if (await done.isVisible()) await done.click();
  // Closed before the next one opens, so its days are never on the page twice.
  await expect(cell).toHaveCount(0);
  return iso;
}
