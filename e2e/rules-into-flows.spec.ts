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
    // Rules waits under the More tab.
    await page.getByTestId('section-tabs').first().getByRole('button', { name: 'More' }).click();
    await expect(page.getByRole('menuitem', { name: 'Rules', exact: true })).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('rules-moving-banner')).toHaveCount(0);
    await expect(page.getByTestId('rule-copy-to-flow')).toHaveCount(0);
    const status = await page.request.get('/api/automations/rules-into-flows');
    expect(status.status()).toBe(200);
    expect(await status.json()).toEqual({ enabled: false, has_rules: null });
  });
});

// V1 P3 row 10c: with the switch unset the flow builder's trigger picker is as before.
test.describe('Rules into Flows in the flow builder with AUTOMATION_RULES_INTO_FLOWS_ENABLED unset', () => {
  test('the trigger picker offers none of the seven new triggers', async ({ page }) => {
    await login(page, fixtures().users.agent);
    await page.goto('/flows');
    await page.getByRole('button', { name: 'Add automation' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /Start from scratch/ }).click();
    await dialog.getByPlaceholder('e.g. Welcome menu').fill(`Rules picker ${fixtures().runId}`);
    await dialog.getByRole('button', { name: 'Create blank flow' }).click();
    await expect(page).toHaveURL(/\/flows\/[0-9a-f-]{36}/);
    // The simple builder's trigger menu lists every offered trigger.
    await page.getByTestId('editor-more').click();
    await page.getByRole('menuitemradio', { name: 'Simple builder' }).click();
    await page.getByRole('combobox').filter({ hasText: /keyword/i }).first().click();
    await expect(page.getByRole('option', { name: 'Tag is added' })).toHaveCount(1);
    for (const title of ['Tag is removed', 'Contact field changes', 'Chat is assigned', 'Date in a contact field',
      'Any message is received', 'Button or list option is tapped', 'On a schedule']) {
      await expect(page.getByRole('option', { name: title })).toHaveCount(0);
    }
  });
});
