import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

// Backlog 314: "Cost per qualified lead" in "From ad to customer", at 320, 768 and 1440 pixels, light and dark, with the keyboard.
// Ads need a Meta login, so the browser gets the answers of the ads routes here and Meta is never asked. The figures themselves are
// qualified-leads.integration.test.ts.
const totals = { spend: 1234567.5, impressions: 1000, clicks: 10, linkClicks: 8, conversationsStarted: 4, leads: 0, metaPurchases: 0 };
const answers: Record<string, unknown> = {
  status: { enabled: true, connection: { id: 'c', status: 'active', adAccountId: '1', adAccountName: 'Main', adAccountCurrency: 'INR', pageId: '2', pageName: 'Page', scopes: [] } },
  accounts: { accounts: [] },
  manage: { manageEnabled: false, createMissingScopes: [], pageName: 'Page' },
  overview: { spendByCurrency: [{ currency: 'INR', spend: totals.spend }], totals, reach: null, frequency: null, conversationsInBodhinox: 4, revenueByCurrency: [], daily: [],
    platforms: [], topCampaigns: [], insightsSyncedAt: null, previous: { from: '2026-01-01', to: '2026-01-02', totals, conversationsInBodhinox: 0 } },
  breakdowns: { currency: 'INR', rows: [] },
  quality: { rows: [
    { adId: '1', name: 'Diwali sale for the new collection of lamps and gifts', currency: 'INR', spend: 1234567.5, chats: 1200, replied: 1100, deals: 320, won: 12, qualified: 250 },
    { adId: '2', name: 'No spend', currency: null, spend: 0, chats: 3, replied: 1, deals: 2, won: 0, qualified: 1 },
    { adId: '3', name: 'No lead', currency: 'INR', spend: 90, chats: 2, replied: 0, deals: 0, won: 0, qualified: 0 },
  ] },
};

test('the cost per qualified lead fits a phone, a tablet and a wide page', async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.viewer);
  await page.route('**/api/meta-ads/**', (route) => {
    const answer = answers[new URL(route.request().url()).pathname.split('/').pop()!];
    return answer ? route.fulfill({ json: answer }) : route.fulfill({ status: 503, json: { error: 'not here' } });
  });
  for (const { width, scheme } of [{ width: 1440, scheme: 'light' }, { width: 768, scheme: 'dark' }, { width: 320, scheme: 'light' }, { width: 320, scheme: 'dark' }] as const) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    await page.goto('/ads?tab=results');
    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
    const block = page.getByTestId('ads-quality');
    await expect(block.getByText('Lead forms are not included.')).toBeVisible();
    if (width === 320) {
      const items = block.getByRole('listitem');
      await expect(items.first()).toContainText('Cost per qualified lead ₹4,938.27 · 250 people');
      await expect(items.nth(1)).toContainText('Cost per qualified lead - · 1 person');
      await expect(items.nth(2)).not.toContainText('qualified');
    } else {
      await expect(block.getByRole('columnheader', { name: 'Cost per qualified lead' })).toBeVisible();
      await expect(block.getByRole('row').nth(1)).toContainText('₹4,938.27 250 people');
      await expect(block.getByRole('row').nth(2)).toContainText('- 1 person');
      await expect(block.getByRole('row').nth(3)).toContainText('- 0 people');
    }
    if (width === 768) {
      const box = block.getByRole('group', { name: 'From ad to customer' });
      await box.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => box.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0);
    }
    expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('main')].every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);
    await block.screenshot({ path: testInfo.outputPath(`ads-quality-${width}-${scheme}.png`) });
  }
});
