import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { pickOption } from './ui';

// Phase 10 (click-to-WhatsApp ads). Local and CI runs leave META_ADS_ENABLED
// unset, so every Meta-calling part must show its "not enabled" state and no
// Meta network is involved. Referral capture, the ad-click flow trigger and the
// ad segment filter need no Meta permission and work with the flag off.

test.describe('ads with META_ADS_ENABLED unset', () => {
  test('the Ads page needs a session', async ({ page }) => {
    await page.goto('/ads');
    await expect(page).toHaveURL(/\/login/);
  });

  test('the Ads page shows the setup checklist, waiting on ads being switched on', async ({ page }) => {
    await login(page, fixtures().users.admin);
    await page.goto('/ads');
    // The page is named after its section, "Khaga Ads Manager" (the dashboard header also has an h1, so look in the page content only).
    await expect(page.getByRole('main').getByRole('heading', { level: 1, name: 'Khaga Ads Manager', exact: true })).toBeVisible();
    const setup = page.getByTestId('ads-setup');
    await expect(setup).toBeVisible();
    await expect(setup.getByText('Ads switched on')).toBeVisible();
    await expect(page.getByTestId('ads-setup-enable')).toHaveAttribute('data-status', 'todo');
    // Connecting Meta waits on ads being switched on, so it offers no button yet; the checklist cannot be hidden.
    await expect(page.getByTestId('ads-setup-connect')).toHaveAttribute('data-status', 'blocked');
    await expect(page.getByTestId('ads-setup-connect').getByRole('link')).toHaveCount(0);
    await expect(setup.getByRole('button', { name: 'Hide setup' })).toHaveCount(0);
  });

  test('Settings > Ads shows not configured', async ({ page }) => {
    await login(page, fixtures().users.admin);
    await page.goto('/settings?tab=ads');
    await expect(page.getByText('Meta ads are not enabled on this deployment yet.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect with Facebook' })).toHaveCount(0);
  });

  test('an agent saves and activates a flow with the ad-click trigger', async ({ page }) => {
    await login(page, fixtures().users.agent);
    await page.goto('/flows');
    await page.getByRole('button', { name: 'Add automation' }).first().click();
    // A gallery template already passes activation checks; a blank flow has no steps.
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Search templates').fill('welcome menu');
    // Pick the card by its exact name: other templates' descriptions can mention it
    // (Journey menu is "A welcome menu with four journeys").
    await dialog.getByRole('button', { name: 'Use this: Welcome menu', exact: true }).click();
    await expect(page).toHaveURL(/\/flows\/[0-9a-f-]{36}/);
    // The trigger panel lives in the list view; the editor opens on the canvas.
    await page.getByTestId('editor-more').click();
    await page.getByRole('menuitemradio', { name: 'Simple builder' }).click();

    await page.getByRole('combobox').filter({ hasText: 'A message contains a keyword' }).click();
    await page.getByRole('option', { name: 'Click-to-WhatsApp ad' }).click();
    await page.getByLabel('Ad IDs (optional)').fill('1234567890');
    await page.getByLabel('Ad IDs (optional)').press('Enter');
    // Save now sits in the editor's ⋮ menu.
    await page.getByTestId('editor-more').click();
    await page.getByRole('menuitem', { name: 'Save now' }).click();
    await expect(page.getByText('Saved.').first()).toBeVisible();
    await page.getByTestId('flow-version-bar').getByRole('button', { name: 'Set live', exact: true }).click();
    // Publishing makes v1 live; the ⋮ menu then offers Pause.
    // Live / Draft shows under the flow's name.
    await expect(page.getByTestId('flow-status').getByText('Live v1')).toBeVisible();
    await page.getByTestId('editor-more').click();
    await expect(page.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.reload();
    await page.getByTestId('editor-more').click();
    await page.getByRole('menuitemradio', { name: 'Simple builder' }).click();
    await expect(page.getByRole('combobox').filter({ hasText: 'Click-to-WhatsApp ad' })).toBeVisible();
    await expect(page.getByText('1234567890', { exact: true })).toBeVisible();
  });

  test('an agent saves a segment of contacts who clicked an ad and broadcasts to it', async ({ page }) => {
    await login(page, fixtures().users.agent);
    // Segments live on their own tab (Contacts > Segments) as rows.
    await page.goto('/contacts/segments');
    await page.getByRole('button', { name: 'Add segment' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill(`Ad clickers ${fixtures().runId}`);
    const row = dialog.getByTestId('segment-condition');
    await pickOption(page, row.getByLabel('Field'), 'Clicked an ad');
    await expect(dialog.getByTestId('segment-count')).toBeVisible();
    await dialog.getByRole('button', { name: 'Add segment' }).click();
    await expect(dialog).toBeHidden();
    // The segment's name opens the people in it.
    const segmentRow = page.locator('[data-segment-row]').filter({ hasText: `Ad clickers ${fixtures().runId}` });
    await segmentRow.getByRole('link', { name: new RegExp(`Ad clickers ${fixtures().runId}`) }).click();
    await expect(page).toHaveURL(/\/contacts\?segment=/);
    await expect(page.locator('[data-active-filters]')).toContainText(`Segment: Ad clickers ${fixtures().runId}`);
    const segmentId = new URL(page.url()).searchParams.get('segment')!;

    // "Broadcast to these leads" opens /broadcasts/new?segmentId=...; the
    // audience step must start on that segment, not on all contacts.
    // With one channel the wizard opens on the template, then the audience.
    await page.goto(`/broadcasts/new?segmentId=${encodeURIComponent(segmentId)}`);
    await page.getByRole('button', { name: /e2e_template/ }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByLabel('Choose a segment')).toContainText(`Ad clickers ${fixtures().runId}`);

    // An id that is not one of this workspace's segments is ignored.
    await page.goto('/broadcasts/new?segmentId=00000000-0000-0000-0000-000000000000');
    await page.getByRole('button', { name: /e2e_template/ }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByLabel('Choose a segment')).toHaveCount(0);
  });
});
