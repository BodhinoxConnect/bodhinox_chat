import { expect, test, type Page } from '@playwright/test';
import type pg from 'pg';
import en from '../messages/en.json';
import { fixtures, login, type Role } from './fixtures';
import { testDatabase } from './global-setup';

// A03 (222): archiving alerts, older alerts and the unread number on the browser tab. The switch is set in
// scripts/e2e-server.cjs. The titles are made up; the alerts of these two test members are removed before and after.
const t = en.Notifications;
const a = t.archive;

async function withDb<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = await testDatabase();
  try { return await run(db); } finally { await db.end(); }
}
const clear = () => withDb(async (db) => {
  const { users } = fixtures();
  await db.query('DELETE FROM notifications WHERE user_id = ANY($1::uuid[])', [[users.agent.id, users.viewer.id]]);
});
/** `count` alerts "<name> 1..n", each older than the one before; `same`: all of the same moment. */
const seed = (role: Role, name: string, count: number, { read = true, minutes = 0, same = false } = {}) => withDb((db) => {
  const { accountA, users } = fixtures();
  return db.query(`INSERT INTO notifications(account_id,user_id,type,title,read_at,created_at)
    SELECT $1,$2,'mention',$3||' '||n,CASE WHEN $4 THEN now() END,now() - ($5 + CASE WHEN $6 THEN 0 ELSE n END) * interval '1 minute' FROM generate_series(1,$7::int) n`,
  [accountA, users[role].id, name, read, minutes, same, count]);
});
const list = (page: Page) => page.locator('[data-support-area="notifications.list"]');
const row = (page: Page, name: string) => list(page).getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
const archiveOf = (page: Page, name: string) => list(page).getByRole('button', { name: `${a.action} ${name}`, exact: true });
const chip = (page: Page, name: string) => page.getByRole('main').locator('[data-support-area="notifications.filters"]').getByRole('button', { name, exact: true });
const isUpdate = (url: URL) => url.pathname === '/api/crm/notifications';

test.describe('alerts: archive, older ones and the tab', () => {
  test.beforeEach(clear);
  test.afterEach(clear);

  test('archives one and all read, and the number follows on the tab', async ({ page }) => {
    test.slow();
    await seed('agent', 'Fresh', 3, { read: false });
    await seed('agent', 'Seen', 3, { minutes: 10 });
    await login(page, fixtures().users.agent);
    await page.goto('/notifications');
    await expect(row(page, 'Fresh 1')).toBeVisible({ timeout: 90_000 });
    await expect(page).toHaveTitle(/^\(3\) (?!\()/);

    // Refused: the row comes back with a message.
    await page.route(isUpdate, (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"no"}' }) : route.fallback()));
    await archiveOf(page, 'Fresh 2').click();
    await expect(page.getByText(a.failed)).toBeVisible();
    await expect(list(page).getByRole('listitem').nth(1)).toContainText('Fresh 2');
    await page.unroute(isUpdate);

    // With the keyboard: the focus goes to the next alert's button.
    await archiveOf(page, 'Fresh 2').focus();
    await page.keyboard.press('Enter');
    await expect(row(page, 'Fresh 2')).toHaveCount(0);
    await expect(archiveOf(page, 'Fresh 3')).toBeFocused();
    await expect(page).toHaveTitle(/^\(2\) (?!\()/, { timeout: 30_000 });

    // The title on a page change inside the app: the new page's own title, the number once.
    await page.locator('[data-nav-section="contacts"]').first().click();
    await expect(page).toHaveURL(/\/contacts/, { timeout: 90_000 });
    await expect(page).toHaveTitle(/^\(2\) (?!\()/);
    await page.goBack();
    await expect(row(page, 'Fresh 1')).toBeVisible({ timeout: 60_000 });
    await expect(row(page, 'Fresh 2')).toHaveCount(0);
    await expect(page).toHaveTitle(/^\(2\) (?!\()/);

    await page.getByRole('main').getByRole('button', { name: en.UiKit.more, exact: true }).click();
    await page.getByRole('menuitem', { name: a.allRead }).click();
    await expect(list(page).getByRole('listitem')).toHaveCount(2);
    await chip(page, a.filter).click();
    await expect(list(page).getByRole('listitem')).toHaveCount(4);
    await expect(row(page, 'Fresh 2')).toBeVisible();
    await expect(list(page).locator('[data-archive]')).toHaveCount(0);
    await chip(page, t.filter.all).click();
    await expect(list(page).getByRole('listitem')).toHaveCount(2);

    // The panel of the bell: archived alerts stay out; the last unread ones go and the tab has its own title again.
    await page.locator('header').getByRole('button', { name: /notification/i }).first().click();
    const panel = page.locator('[data-notifications-panel]');
    await expect(panel.getByRole('listitem')).toHaveCount(2);
    await panel.getByRole('button', { name: `${a.action} Fresh 1`, exact: true }).click();
    await expect(panel.getByRole('listitem')).toHaveCount(1);
    await panel.getByRole('button', { name: `${a.action} Fresh 3`, exact: true }).click();
    await expect(panel.getByText(t.emptyTitle)).toBeVisible();
    await expect(page).toHaveTitle(/^(?!\()/, { timeout: 30_000 });
  });

  test('shows older alerts in steps of 50, each once, at phone width', async ({ page }) => {
    test.slow();
    await page.setViewportSize({ width: 375, height: 800 });
    // The first page ends in the middle of alerts of the same moment.
    await seed('agent', 'New', 30);
    await seed('agent', 'Same', 60, { minutes: 60, same: true });
    await seed('agent', 'Old', 25, { minutes: 120 });
    await login(page, fixtures().users.agent);
    await page.goto('/notifications');
    const items = list(page).getByRole('listitem');
    await expect(items).toHaveCount(50, { timeout: 90_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const older = page.locator('[data-show-older]');
    await older.click();
    await expect(items).toHaveCount(100);
    await expect(items.nth(50).getByRole('button').first()).toBeFocused();
    await older.click();
    await expect(items).toHaveCount(115);
    await expect(older).toHaveCount(0);
    const titles = await list(page).locator('[id^="alert-"].customer-text').allInnerTexts();
    expect(new Set(titles).size).toBe(115);
  });

  test('a viewer reads alerts and cannot archive', async ({ page }) => {
    test.slow();
    await seed('viewer', 'Seen', 2);
    await login(page, fixtures().users.viewer);
    await page.goto('/notifications');
    await expect(row(page, 'Seen 1')).toBeVisible({ timeout: 90_000 });
    await expect(chip(page, a.filter)).toBeVisible();
    await expect(page.locator('[data-archive]')).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('button', { name: en.UiKit.more, exact: true })).toHaveCount(0);
  });
});
