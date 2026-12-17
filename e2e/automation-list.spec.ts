import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

// The Automation section: My Automations (flows), Basic, Keywords, Sequences and
// Rules tabs; a Live switch that refuses an automation with problems, and Rename
// from the row menu.

test('a blank rule lists under Rules, renames from its menu, and a flow with problems will not go live', async ({ page }, testInfo) => {
  // Unique per attempt: a failed attempt leaves its rule behind, and a retry must not count it.
  const runId = `${fixtures().runId}-${testInfo.repeatEachIndex}${testInfo.retry}`;
  // An admin: publishing a flow needs 'flows.publish', which a workspace may withhold from agents.
  await login(page, fixtures().users.admin);
  await page.goto('/automation?channel=whatsapp');

  // A blank rule from "Start from scratch" opens its builder.
  await page.getByRole('button', { name: 'New automation' }).first().click();
  let dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Start from scratch/ }).click();
  await dialog.getByPlaceholder('e.g. Welcome menu').fill(`Rule ${runId}`);
  await dialog.getByRole('button', { name: 'Blank rule' }).click();
  await expect(page).toHaveURL(/\/whatsapp\/automations\/[0-9a-f-]{36}\/edit/);

  // It lists under the Rules tab (an old ?kind=rule link lands there too).
  await page.goto('/automation?channel=whatsapp&kind=rule');
  await expect(page).toHaveURL(/\/automation\/rules\?channel=whatsapp$/);
  await page.getByPlaceholder('Search rules').fill(`Rule ${runId}`);
  const row = page.locator('[data-automation-row^="rule:"]').filter({ hasText: `Rule ${runId}` });
  await expect(row).toHaveCount(1);

  // Rename from the row menu.
  await page.getByRole('button', { name: `More actions: Rule ${runId}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill(`Renamed rule ${runId}`);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Renamed', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Search rules').fill(`Renamed rule ${runId}`);
  await expect(page.locator('[data-automation-row^="rule:"]').filter({ hasText: `Renamed rule ${runId}` })).toHaveCount(1);

  // A blank flow has no steps: its Live switch refuses with the problem count and stays off.
  // New automation lives on the My Automations tab, not on Rules.
  await page.goto('/automation?channel=whatsapp');
  await page.getByRole('button', { name: 'New automation' }).first().click();
  dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Start from scratch/ }).click();
  await dialog.getByPlaceholder('e.g. Welcome menu').fill(`Empty flow ${runId}`);
  await dialog.getByRole('button', { name: 'Create blank flow' }).click();
  await expect(page).toHaveURL(/\/flows\/[0-9a-f-]{36}/);
  await page.goto('/automation?channel=whatsapp');
  await page.getByPlaceholder('Search automations').fill(`Empty flow ${runId}`);
  const live = page.getByRole('switch', { name: `Empty flow ${runId} live` });
  await live.click();
  await expect(page.getByText(/has \d+ problems?\. Open it to fix\./)).toBeVisible();
  await expect(live).not.toBeChecked();
});

test('the five Automation tabs open, in light and dark and on a 320px phone', async ({ page }) => {
  await login(page, fixtures().users.admin);
  const tabs: [string, string, string][] = [
    ['My Automations', '/automation', 'automation-page'],
    ['Basic', '/automation/basic', 'automation-basics'],
    ['Keywords', '/automation/keywords', 'keywords-page'],
    ['Sequences', '/automation/sequences', 'automation-page'],
    ['Rules', '/automation/rules', 'automation-page'],
  ];
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [, path, testId] of tabs) {
      await page.goto(path);
      await expect(page.getByTestId(testId)).toBeVisible();
    }
  }
  // The tabs link to each other.
  await page.goto('/automation');
  for (const [name, path] of tabs.slice(1)) {
    await page.getByRole('link', { name, exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`${path}(\\?|$)`));
  }
  // A 320px phone: each tab still renders without sideways scrolling of the page.
  await page.setViewportSize({ width: 320, height: 720 });
  for (const [, path, testId] of tabs) {
    await page.goto(path);
    await expect(page.getByTestId(testId)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  }
});
