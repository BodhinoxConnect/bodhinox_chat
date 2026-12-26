import { expect, test, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { pickOption } from './ui';

// v3.2-b: what a member with a custom role sees while the levels load, fail, change and move with the workspace, and the
// way from "Billing admin" in Settings to that member's first page (CUSTOM_ROLES_ENABLED, on in scripts/e2e-server.cjs).

const ACCESS = '/api/account/my-access';
const menu = (page: Page) => page.getByRole('complementary', { name: 'Primary' });
const inboxLink = (page: Page) => menu(page).getByRole('link', { name: /^Inbox/ });
const noAccess = (page: Page) => page.getByTestId('no-access');
/** The connection is back: an open tab reads its levels again. */
const online = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('online')); });

/** Puts a user in another workspace. Older than their own, so the first sign-in opens it. */
const join = (accountId: string, userId: string, customRoleId: string | null = null) => withDb((db) => db.query(
  `INSERT INTO account_memberships(account_id,user_id,role,custom_role_id,created_at) VALUES($1,$2,'agent',$3,now()-interval '1 day')`,
  [accountId, userId, customRoleId]));

test.describe('a member with a custom role', () => {
  let shared: Workspace, own: Workspace, roleId: string;
  const setLevels = (levels: Record<string, string>) => withDb((db) => db.query('UPDATE account_roles SET access=$2::jsonb WHERE id=$1', [roleId, JSON.stringify(levels)]));

  test.beforeAll(async () => {
    shared = await seedWorkspace('role-desk');
    own = await seedWorkspace('role-member');
    roleId = await withDb(async (db) => (await db.query(
      `INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,'Desk without deals','agent','{"deals":"none"}'::jsonb) RETURNING id`, [shared.accountId])).rows[0].id);
    await join(shared.accountId, own.owner.id, roleId);
  });
  test.beforeEach(async () => { await setLevels({ deals: 'none' }); });
  test.afterAll(async () => { await removeWorkspaces([shared.accountId, own.accountId], [shared.owner.id, own.owner.id]); });

  test('a member with a plain role never asks for the levels', async ({ page }) => {
    const asked: string[] = [];
    page.on('request', (request) => { if (new URL(request.url()).pathname === ACCESS) asked.push(request.url()); });
    await login(page, fixtures().users.agent);
    for (const path of ['/contacts', '/settings?tab=profile']) {
      await page.goto(path);
      await expect(menu(page)).toBeVisible();
      await settled(page);
      await online(page);
    }
    await settled(page);
    expect(asked).toEqual([]);
  });

  test('waits for the levels, opens without them after two failures, and closes the page once they are here', async ({ page }) => {
    await login(page, own.owner);
    // Home has its own answer first, so only the next page's requests are counted.
    await expect(menu(page)).toBeVisible();
    let asked = 0, failing = true;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**${ACCESS}`, async (route) => {
      asked++;
      await held;
      await (failing ? route.fulfill({ status: 500, json: { error: 'e2e' } }) : route.continue());
    });
    await page.goto('/pipelines');
    await expect.poll(() => asked).toBe(1);
    // Neither the menu nor the page while the levels are unknown: nothing closed is shown for a moment.
    await expect(menu(page)).toHaveCount(0);
    await expect(page.locator('main')).toHaveCount(0);

    release();
    await expect(menu(page)).toBeVisible();
    expect(asked).toBe(2);
    await expect(noAccess(page)).toHaveCount(0);

    failing = false;
    await online(page);
    await expect(noAccess(page)).toBeVisible();
    await expect(inboxLink(page)).toBeVisible();
  });

  test('a change of the role reaches the open page without a reload', async ({ page }) => {
    await login(page, own.owner);
    await page.goto('/pipelines');
    await expect(noAccess(page)).toBeVisible();
    await page.evaluate(() => { document.body.dataset.e2eSame = 'yes'; });
    // The server may answer from its session cache for a few seconds, so the tab is returned to until the answer is new.
    const until = (shown: number) => expect(async () => {
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await expect(noAccess(page)).toHaveCount(shown, { timeout: 2_000 });
    }).toPass({ timeout: 45_000 });
    await setLevels({});
    await until(0);
    await setLevels({ deals: 'none' });
    await until(1);
    expect(await page.evaluate(() => document.body.dataset.e2eSame)).toBe('yes');
  });

  test('the levels belong to one workspace: switching to their own opens everything, and back closes it again', async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, own.owner);
    const switchTo = async (name: string) => {
      await page.getByTestId('account-menu').click();
      await page.getByRole('menuitem', { name: new RegExp(name) }).click();
      await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
      await settled(page);
      await page.goto('/pipelines');
      await expect(menu(page)).toBeVisible();
    };
    await page.goto('/pipelines');
    await expect(noAccess(page)).toBeVisible();
    await switchTo(own.name);
    await expect(noAccess(page)).toHaveCount(0);
    await switchTo(shared.name);
    await expect(noAccess(page)).toBeVisible();
  });

  test('the address of a closed page says why on a 360 px phone, without side scroll', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await login(page, own.owner);
    await page.goto('/pipelines');
    await expect(noAccess(page)).toContainText('You do not have access to this page.');
    await expect(page).toHaveURL(/\/pipelines/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
    await noAccess(page).getByRole('link', { name: 'Open your profile' }).click();
    await expect(page).toHaveURL(/tab=profile/);
    await expect(noAccess(page)).toHaveCount(0);
  });
});

test.describe('billing admin', () => {
  let shop: Workspace, accountant: Workspace;
  test.beforeAll(async () => {
    shop = await seedWorkspace('billing-shop');
    accountant = await seedWorkspace('billing-member');
    await join(shop.accountId, accountant.owner.id);
  });
  test.afterAll(async () => { await removeWorkspaces([shop.accountId, accountant.accountId], [shop.owner.id, accountant.owner.id]); });

  test('the owner makes one; that member signs in to Plan & billing and has no Inbox', async ({ page, browser }) => {
    test.setTimeout(300_000);
    await login(page, shop.owner);
    await page.goto('/settings?tab=roles');
    await expect(inboxLink(page)).toBeVisible();
    await page.getByRole('button', { name: 'Billing admin', exact: true }).click();
    const editor = page.getByRole('dialog');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toHaveCount(0);

    await page.goto('/settings?tab=members');
    const row = page.locator('[data-support-area="settings.team.members"] li').filter({ hasText: accountant.owner.email });
    await pickOption(page, row.getByRole('combobox'), 'Billing admin');
    await expect(page.getByText(/^Updated .* to Billing admin$/)).toBeVisible();

    const context = await browser.newContext();
    try {
      const theirs = await context.newPage();
      await login(theirs, accountant.owner);
      await expect(theirs).toHaveURL(/\/settings\?tab=plan/, { timeout: 60_000 });
      await expect(theirs.getByRole('heading', { name: 'Plan & billing', exact: true })).toBeVisible();
      await expect(menu(theirs)).toBeVisible();
      await expect(inboxLink(theirs)).toHaveCount(0);
      await theirs.goto('/inbox');
      await expect(noAccess(theirs)).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
