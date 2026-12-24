import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// Settings › Workspace: the sticky "Unsaved changes" bar must save what is in the form when Save is
// pressed, not what was there at the first keystroke (the bar appears on that keystroke and does
// not re-render while typing continues). The link name follows the typed name.
let workspace: Workspace;

test.describe('settings save bar', () => {
  test.beforeAll(async () => { workspace = await seedWorkspace('settings-save'); });
  test.afterAll(async () => { await removeWorkspaces([workspace.accountId], [workspace.owner.id]); });

  test('saves the whole typed workspace name and the link name that follows it', async ({ page }) => {
    const name = `Bloom Boutique ${Date.now().toString(36)}`;
    await login(page, workspace.owner);
    await page.goto('/settings?tab=workspace');
    const field = page.locator('#workspace-name');
    await expect(field).toBeEnabled();
    await field.click();
    await field.press('ControlOrMeta+a');
    await field.pressSequentially(name);
    const slug = await page.locator('#workspace-slug').inputValue();
    expect(slug).toMatch(/^bloom-boutique-/);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);

    const saved = await withDb(async (db) => (await db.query('SELECT name, slug FROM accounts WHERE id=$1', [workspace.accountId])).rows[0] as { name: string; slug: string });
    expect(saved).toEqual({ name, slug });
  });

  // The form used to appear before the signed-in person's workspace was known and to start again when it was,
  // dropping what had been typed.
  test('keeps typed text when the workspace is slow to arrive', async ({ page }) => {
    await login(page, workspace.owner);
    let held = 0;
    await page.route('**/api/crm/profiles?*', async (route) => {
      held += 1;
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      await route.continue();
    });
    await page.goto('/settings?tab=workspace');
    const field = page.locator('#workspace-name');
    await expect(field).toBeEnabled();
    await field.fill('Typed early');
    // Longer than the wait above.
    await page.waitForTimeout(7_000);
    expect(held).toBeGreaterThan(0);
    await expect(field).toHaveValue('Typed early');
    await expect(page.locator('#workspace-slug')).toHaveValue('typed-early');
  });
});

// Settings › Channels: the Connect choosers. Instagram is off in local and CI runs, so these tests stub the
// browser's channel state and Instagram status (both answered by the browser here; no server change) to show
// the card as a deployment with both Unified Login configurations would. CHOOSER_SCREENSHOT_DIR (local runs
// only) saves full-page screenshots of each chooser at desktop and phone width; CI leaves it unset.
const SCREENSHOT_DIR = process.env.CHOOSER_SCREENSHOT_DIR;
const INSTAGRAM_STATUS = {
  enabled: true, appId: '1', humanAgentEnabled: false, unifiedAvailable: true, unifiedPageAvailable: true, instagramLoginAvailable: false,
  accounts: [{
    id: '00000000-0000-4000-8000-0000000000a1', igUserId: '17841400000000001', username: 'chooser_shop', name: null, status: 'active',
    scopes: ['instagram_basic', 'instagram_manage_messages'], missingScopes: { dm: [], comments: ['instagram_manage_comments'] },
    accessExpiresAt: null, lastWebhookAt: null, lastErrorCode: null, unsupportedEventCount: 0, unsupportedEventLastAt: null,
    connectedAt: '2026-12-05T08:00:00.000Z', disconnectedAt: null, connectionKind: 'unified', facebookPageId: null,
  }],
};

async function stubInstagram(page: Page) {
  await page.route('**/api/account/channels', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    body.enabled = Array.from(new Set([...(body.enabled ?? []), 'instagram']));
    body.channels.instagram = { ...body.channels.instagram, available: true, unavailableReason: null, enabled: true, state: 'live', connection: 'live' };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/instagram/status', (route) => route.fulfill({ json: INSTAGRAM_STATUS }));
}

async function shoot(page: Page, name: string) {
  if (!SCREENSHOT_DIR) return;
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}-desktop.png`), fullPage: true });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}-390.png`), fullPage: true });
  if (size) await page.setViewportSize(size);
}

test.describe('connect choosers', () => {
  test('an admin opens the Instagram chooser and sees both ways; the browser only follows a Facebook URL', async ({ page }) => {
    await stubInstagram(page);
    const starts: unknown[] = [];
    await page.route('**/api/instagram/unified/start', (route) => {
      starts.push(route.request().postDataJSON());
      return route.fulfill({ json: { url: 'https://evil.test/dialog/oauth' } });
    });
    await login(page, fixtures().users.admin);
    await page.goto('/settings?tab=instagram');
    await expect(page.getByTestId('instagram-account-row').getByText('@chooser_shop', { exact: true })).toBeVisible();
    await expect(page.getByTestId('instagram-page-check')).toContainText("If DMs don't arrive, reconnect with your Facebook Page.");
    await expect(page.getByRole('button', { name: 'Reconnect with Facebook Page' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect with Facebook Page', exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Connect another account' }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect Instagram' });
    await expect(dialog).toBeVisible();
    const page1 = dialog.getByRole('button', { name: /Linked to a Facebook Page/ });
    const instagramOnly = dialog.getByRole('button', { name: /Instagram only/ });
    await expect(page1).toContainText('Recommended');
    await expect(instagramOnly).toContainText('Use this if your Instagram has no Facebook Page.');
    await expect(dialog.getByText(/Personal accounts can't connect/)).toBeVisible();
    await shoot(page, 'instagram-chooser');

    // The start answered a URL off Facebook: the guard refuses it and the page stays.
    await page1.click();
    await expect(page.getByText('Could not connect Instagram')).toBeVisible();
    expect(starts).toEqual([{ page: true }]);
    await expect(page).toHaveURL(/\/settings\?tab=instagram/);
  });

  test('a member sees the Instagram card without any Connect button', async ({ page }) => {
    await stubInstagram(page);
    await login(page, fixtures().users.agent);
    await page.goto('/settings?tab=instagram');
    await expect(page.getByTestId('instagram-account-row').getByText('@chooser_shop', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Connect/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Reconnect with Facebook Page' })).toHaveCount(0);
  });

  test('an admin opens the WhatsApp chooser; API details open the manual form', async ({ page }) => {
    await login(page, fixtures().users.admin);
    await page.goto('/settings?tab=whatsapp');
    await page.getByRole('button', { name: /^(Connect WhatsApp|Add number)$/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Connect WhatsApp' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('A number on the WhatsApp Business app')).toBeVisible();
    await expect(dialog.getByText('Not supported yet. Use another number for now.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /I already have API details/ })).toBeVisible();
    await shoot(page, 'whatsapp-chooser');
    await dialog.getByRole('button', { name: /I already have API details/ }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Add a number', { exact: true })).toBeVisible();
  });
});
