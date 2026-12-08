import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

// V1 P3 row 10b (Rules into Flows screens). Local and CI runs leave
// AUTOMATION_RULES_INTO_FLOWS_ENABLED unset, so the Rules tab, the rule list and
// the rule menu must look exactly as before: no banner, no Copy to a flow, and the
// status route says the switch is off. The switched-on screens are covered by the
// component and route tests.

test.describe('Rules into Flows with AUTOMATION_RULES_INTO_FLOWS_ENABLED unset', () => {
  test('the Rules tab shows as before, with no banner', async ({ page }) => {
    await login(page, fixtures().users.admin);
    await page.goto('/automation/rules');
    await expect(page.getByTestId('automation-page')).toBeVisible();
    await expect(page.getByTestId('section-tabs').first().getByRole('link', { name: 'Rules', exact: true })).toHaveCount(1);
    await expect(page.getByTestId('rules-moving-banner')).toHaveCount(0);
    await expect(page.getByTestId('rule-copy-to-flow')).toHaveCount(0);
    const status = await page.request.get('/api/automations/rules-into-flows');
    expect(status.status()).toBe(200);
    expect(await status.json()).toEqual({ enabled: false, has_rules: null });
  });
});
