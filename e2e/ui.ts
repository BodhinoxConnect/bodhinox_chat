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
