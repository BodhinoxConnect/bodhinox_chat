import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

// v3.3-c (IG_MULTI_CONNECT_ENABLED): several Instagram accounts connected in one go after the Meta login. Instagram is off
// in these runs, so its answers are stubs, nothing is connected and no request leaves the machine.

const NAMES = ['one_shop', 'two_shop', 'three_shop'];
const idOf = (i: number) => `1784140000000000${i + 1}`;

test('an admin ticks two of three accounts; one connects, the other can be tried again', async ({ page }) => {
  await page.route('**/api/account/channels', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    body.enabled = Array.from(new Set([...(body.enabled ?? []), 'instagram']));
    body.channels.instagram = { ...body.channels.instagram, available: true, unavailableReason: null, enabled: true, state: 'live', connection: 'none' };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/instagram/status', (route) => route.fulfill({ json: { enabled: true, appId: '1', humanAgentEnabled: false, unifiedAvailable: true,
    instagramLoginAvailable: false, multiConnectEnabled: true, accounts: [] } }));
  await page.route('**/api/instagram/unified/accounts', (route) => route.fulfill({ json: { accounts: NAMES.map((username, i) => ({ instagramUserId: idOf(i), username })) } }));
  const asked: unknown[] = [];
  await page.route('**/api/instagram/unified/connect', async (route) => {
    const body = route.request().postDataJSON() as { instagramUserIds: string[] };
    asked.push(body);
    await route.fulfill({ json: { results: body.instagramUserIds.map((instagramUserId) => (asked.length === 1 && instagramUserId === idOf(2)
      ? { instagramUserId, ok: false, code: 'not_tried' } : { instagramUserId, ok: true, instagramAccountId: 'x' })) } });
  });

  await login(page, fixtures().users.admin);
  await page.goto('/settings?tab=instagram&instagram_unified=select');
  const box = (i: number) => page.getByRole('checkbox', { name: `@${NAMES[i]}`, exact: true });
  await expect(page.getByRole('button', { name: 'Connect accounts' })).toBeDisabled();
  await box(0).press('Space');
  // The whole row is the target, not only the box.
  await page.getByText(`@${NAMES[2]}`).click();
  await page.getByRole('button', { name: 'Connect 2 accounts' }).press('Enter');

  await expect(page.getByRole('status').filter({ hasText: '1 of 2 accounts connected' })).toBeVisible();
  await expect(box(0)).toHaveAccessibleDescription('Connected');
  await expect(box(0)).toBeDisabled();
  await expect(box(1)).not.toBeChecked();
  await expect(box(2)).toHaveAccessibleDescription('Not tried yet');
  await expect(box(2)).toBeChecked();

  // The account that was not reached is still ticked, so one more press is enough.
  await page.getByRole('button', { name: 'Connect 1 account', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '2 of 2 accounts connected' })).toBeVisible();
  await expect(box(2)).toHaveAccessibleDescription('Connected');
  await expect(box(1)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Connect \d/ })).toHaveCount(0);
  expect(asked).toEqual([{ instagramUserIds: [idOf(0), idOf(2)] }, { instagramUserIds: [idOf(2)] }]);
});
