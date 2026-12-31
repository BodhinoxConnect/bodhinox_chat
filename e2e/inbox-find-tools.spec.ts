import { expect, test, type Page } from '@playwright/test';
import type pg from 'pg';
import en from '../messages/en.json';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// A03: shared views, arranging the inbox, the search of people, notes and tickets, and open chats in the assign menus.
// The switch is set in scripts/e2e-server.cjs. The team default and the layouts change what the inbox opens on, so the
// views and layouts of these test members are removed before and after.
const t = en.FindTools;
const saved = en.Inbox.savedFilters;

async function withDb<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = await testDatabase();
  try { return await run(db); } finally { await db.end(); }
}
const clear = () => withDb(async (db) => {
  const { accountA } = fixtures();
  await db.query('DELETE FROM saved_filters WHERE account_id = $1', [accountA]);
  await db.query('UPDATE member_preferences SET inbox_layout = NULL WHERE account_id = $1', [accountA]);
});
/** A chat with one message and a private note of the agent's. */
const seedChat = (name: string, note: string, phone: string) => withDb(async (db) => {
  const { accountA, users } = fixtures();
  const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
  const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [accountA, users.owner.id, name, phone]);
  const chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,status,assigned_agent_id,last_message_text,last_message_at) VALUES($1,$2,$3,'open',$4,'hello',now())",
    [accountA, users.owner.id, contact, users.agent.id]);
  await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hello')", [accountA, chat]);
  await db.query('INSERT INTO conversation_notes(account_id,conversation_id,author_id,body) VALUES($1,$2,$3,$4)', [accountA, chat, users.agent.id, note]);
  return chat;
});
const phoneOf = (n: number, retry: number) => `9174${retry}${n}${String(parseInt(fixtures().runId, 16) % 1e6).padStart(6, '0')}`;
const wide = { width: 1600, height: 900 };
const views = (page: Page) => page.locator('[data-rail-section="views"]');
const viewWindow = (page: Page) => page.locator('[data-view-dialog]');
const openInbox = async (page: Page, query = '') => {
  await page.goto(`/whatsapp/inbox${query}`);
  await expect(page.locator('[data-status-menu]').first()).toBeVisible({ timeout: 90_000 });
};
/** The section stays open in this browser once unfolded. */
const unfoldViews = async (page: Page) => {
  const heading = views(page).locator('button[aria-expanded]');
  if (await heading.getAttribute('aria-expanded') === 'false') await heading.click();
};
/** Tab until the wanted element has the focus: nothing here is reached with the mouse. */
const tabTo = async (page: Page, selector: string) => {
  for (let i = 0; i < 80; i += 1) {
    if (await page.evaluate((s) => document.activeElement?.matches(s) === true, selector)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab never reached ${selector}`);
};

test.describe('finding and arranging', () => {
  test.use({ actionTimeout: 60_000 });
  test.beforeEach(clear);
  test.afterEach(clear);

  test('an admin shares a view as the team default; an agent\'s inbox opens on it', async ({ page, browser }) => {
    test.slow();
    const { users } = fixtures();
    await page.setViewportSize(wide);
    await login(page, users.admin);
    await openInbox(page, '?filter=unread');
    await page.locator('[data-rail-add="views"]').click();
    await viewWindow(page).getByRole('textbox', { name: saved.nameLabel }).fill('Morning round');
    await viewWindow(page).locator('[data-view-shared="team"]').check();
    await viewWindow(page).locator('[data-view-folder]').fill('Daily');
    await viewWindow(page).locator('[data-view-save]').click();
    await expect(viewWindow(page)).toHaveCount(0);
    await expect(views(page).locator('[data-rail-group-title]')).toHaveText('Daily');
    const options = page.getByRole('button', { name: `Options for view Morning round`, exact: true });
    await options.focus();
    await page.keyboard.press('Enter');
    await viewWindow(page).locator('[data-view-default]').click();
    await viewWindow(page).locator('[data-view-save]').click();
    await expect(viewWindow(page)).toHaveCount(0);
    await expect(options).toBeFocused();

    const other = await browser.newContext({ viewport: wide });
    try {
      const agent = await other.newPage();
      await login(agent, users.agent);
      // The inbox waits 4 seconds for the layout and the views, then opens on all chats and stays there: the list never
      // changes under a member who has begun. A slow test server can miss that, so here the inbox waits for the answers.
      await agent.addInitScript(() => {
        const start = window.setTimeout.bind(window);
        window.setTimeout = ((run: TimerHandler, ms?: number, ...rest: unknown[]) =>
          start(run, ms === 4000 && !window.location.search ? 2 ** 30 : ms, ...rest)) as typeof window.setTimeout;
      });
      const answers = ['/api/account/preferences/inbox-layout', '/api/inbox/saved-filters'].map((path) =>
        agent.waitForResponse((response) => new URL(response.url()).pathname === path, { timeout: 90_000 }));
      await openInbox(agent);
      await Promise.all(answers);
      await expect(agent).toHaveURL(/filter=unread/, { timeout: 30_000 });
      // A link with a filter always wins.
      await openInbox(agent, '?filter=closed');
      await unfoldViews(agent);
      await expect(views(agent).getByRole('button', { name: /Morning round$/ }).first()).toBeVisible();
      await expect(agent).toHaveURL(/filter=closed/);
      // Someone else's view: only a copy.
      await agent.getByRole('button', { name: 'Options for view Morning round', exact: true }).click();
      await expect(viewWindow(agent).getByText(t.views.readOnly)).toBeVisible();
      await expect(viewWindow(agent).locator('[data-view-save], [data-view-delete], [data-view-shared]')).toHaveCount(0);
      await viewWindow(agent).locator('[data-view-copy]').click();
      await expect(views(agent).getByRole('button', { name: 'Morning round (copy)', exact: true })).toBeVisible();

      // A number in the name: refused in plain words, and the window stays.
      await options.click();
      const name = viewWindow(page).getByRole('textbox', { name: saved.nameLabel });
      await name.fill('Call +971 50 123 4567');
      await viewWindow(page).locator('[data-view-save]').click();
      await expect(page.getByText(t.views.errors.phone_search)).toBeVisible();
      // Renamed and private again: gone for the agent, whose own copy stays.
      await name.fill('My round');
      await viewWindow(page).locator('[data-view-shared="me"]').check();
      await viewWindow(page).locator('[data-view-save]').click();
      await expect(viewWindow(page)).toHaveCount(0);
      await openInbox(agent);
      await unfoldViews(agent);
      await expect(views(agent).getByRole('button', { name: 'Morning round (copy)', exact: true })).toBeVisible();
      await expect(views(agent).locator('[data-rail-item^="view-"]')).toHaveCount(1);
      await expect(agent).not.toHaveURL(/filter=/);
    } finally {
      await other.close();
    }

    await page.getByRole('button', { name: 'Options for view My round', exact: true }).click();
    await viewWindow(page).locator('[data-view-delete]').click();
    await page.getByRole('alertdialog').or(page.getByRole('dialog', { name: saved.deleteTitle })).getByRole('button', { name: saved.deleteConfirm, exact: true }).click();
    await expect(viewWindow(page)).toHaveCount(0);
    await expect(views(page).locator('[data-rail-item^="view-"]')).toHaveCount(0);
  });

  test('arranges the inbox with the keyboard only', async ({ page }, info) => {
    test.slow();
    const { users, runId } = fixtures();
    const chat = await seedChat(`Arrange ${runId}`, 'a note', phoneOf(1, info.retry));
    await page.setViewportSize(wide);
    await login(page, users.agent);
    await openInbox(page);
    await expect(page.locator('[data-rail-section="team"]')).toBeVisible();
    await tabTo(page, '[data-arrange-open]');
    await page.keyboard.press('Enter');
    const arrange = page.locator('[data-arrange-inbox]');
    await expect(arrange).toBeVisible();
    await tabTo(page, '[data-arrange-start]');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('option', { name: en.Inbox.conversationList.assignedToMe, exact: true })).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-arrange-start]')).toContainText(en.Inbox.conversationList.assignedToMe);
    await tabTo(page, '[data-arrange-section="team"]');
    await page.keyboard.press('Space');
    await expect(page.locator('[data-arrange-section="team"]')).toHaveAttribute('aria-checked', 'false');
    await tabTo(page, '[data-arrange-card="notes"] button:first-of-type');
    // Notes is third: two up; a third press at the top changes nothing and keeps the focus.
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Enter');
    await expect(arrange.locator('[data-arrange-card]').first()).toHaveAttribute('data-arrange-card', 'notes');
    await expect(arrange.locator('[data-arrange-card="notes"] button').first()).toBeFocused();
    await expect(arrange.getByRole('status')).toHaveText('Notes: place 1 of 9');
    await tabTo(page, '[data-arrange-save]');
    await page.keyboard.press('Enter');
    await expect(arrange).toHaveCount(0);
    await expect(page.locator('[data-arrange-open]')).toBeFocused();
    await expect(page.locator('[data-rail-section="team"]')).toHaveCount(0);

    // Kept on the server: a new load opens on "Assigned to me"; a link to a chat wins, and its cards are in the new order.
    await openInbox(page);
    await expect(page).toHaveURL(/filter=mine/, { timeout: 30_000 });
    await openInbox(page, `?c=${chat}`);
    const cards = page.locator('.studio-panel-body > [data-panel-section]');
    await expect(cards.filter({ hasText: en.Inbox.sidebar.details }).first()).toBeVisible({ timeout: 60_000 });
    const order = await cards.evaluateAll((all) => all.map((card) => card.getAttribute('data-panel-section')));
    expect(order.indexOf('notes')).toBeGreaterThan(-1);
    expect(order.indexOf('notes')).toBeLessThan(order.indexOf('tags'));
    expect(order.indexOf('tags')).toBeLessThan(order.indexOf('details'));
    expect(page.url()).not.toContain('filter=');
  });

  test('a note is found and opens its chat; a slow search of notes never holds the messages; open chats in the assign menus', async ({ page }, info) => {
    test.slow();
    const { users, runId } = fixtures();
    const word = `mango${runId}${info.retry}`;
    const chat = await seedChat(`Finder ${runId}`, `promised a ${word} basket`, phoneOf(2, info.retry));
    await page.setViewportSize(wide);
    await login(page, users.agent);
    await openInbox(page);
    const openSearch = async () => {
      await page.locator('[data-search-messages], [data-message-search]').first().click();
      return page.locator('[data-support-area="inbox.search"]');
    };
    let search = await openSearch();
    await search.getByRole('searchbox').fill(word);
    const hit = search.getByRole('region', { name: en.Inbox.sidebar.notes }).locator('[data-record-hit]');
    await expect(hit).toHaveCount(1, { timeout: 60_000 });
    await expect(hit.locator('mark')).toHaveText(word);
    await hit.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`c=${chat}`));
    await expect(page.locator('[data-assignee]')).toBeVisible({ timeout: 60_000 });

    // Out of time: one line in that part only.
    await page.route('**/api/inbox/search/records?*', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"timeout","code":"timeout"}' }));
    search = await openSearch();
    await search.getByRole('searchbox').fill('hello');
    await expect(search.getByText(t.search.failed.timeout)).toBeVisible({ timeout: 30_000 });
    await expect(search.getByRole('region', { name: t.search.messages }).getByRole('button').first()).toBeVisible({ timeout: 30_000 });
    await page.unroute('**/api/inbox/search/records?*');
    await page.keyboard.press('Escape');

    await page.locator('[data-assignee]').click();
    const counts = page.locator('[data-assign-list] [data-open-count]');
    await expect(counts.first()).toHaveText(/^\d+ (of \d+ )?open$/, { timeout: 30_000 });
    await page.keyboard.press('Escape');
    // Without an answer the menu works as before.
    await page.route('**/api/inbox/open-counts', (route) => route.fulfill({ status: 500, body: '{}' }));
    const asked = page.waitForResponse('**/api/inbox/open-counts');
    await page.locator('[data-assignee]').click();
    await asked;
    await expect(counts).toHaveCount(0);
    await expect(page.locator('[data-assign-list]').getByRole('menuitem').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await page.unroute('**/api/inbox/open-counts');

    await page.locator('[data-select-mode]').click();
    await page.locator('[data-select-all]').click();
    await page.locator('[data-bulk-assign]').click();
    await expect(page.getByRole('menu').locator('[data-open-count]').first()).toBeVisible({ timeout: 30_000 });
  });

  test('phone width: the views and the arrange window fit, and a hidden section leaves the pills', async ({ page }) => {
    test.slow();
    await page.setViewportSize({ width: 375, height: 760 });
    await login(page, fixtures().users.agent);
    await openInbox(page, '?filter=unread');
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    const viewsButton = page.getByRole('button', { name: saved.views, exact: true });
    await viewsButton.click();
    await page.getByRole('menuitem', { name: saved.saveCurrent }).click();
    await viewWindow(page).getByRole('textbox', { name: saved.nameLabel }).fill('Phone view');
    expect(await fits()).toBe(true);
    await viewWindow(page).locator('[data-view-save]').click();
    await expect(viewWindow(page)).toHaveCount(0);
    await page.getByRole('button', { name: `${saved.views}: Phone view`, exact: true }).click();
    await page.getByRole('menuitem', { name: saved.manage }).click();
    await page.getByRole('button', { name: 'Options for view Phone view', exact: true }).click();
    await expect(viewWindow(page).locator('[data-view-delete]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(viewWindow(page)).toHaveCount(0);

    await page.locator('[data-arrange-open]').click();
    const arrange = page.locator('[data-arrange-inbox]');
    await expect(arrange).toBeVisible();
    const box = (await arrange.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    await arrange.locator('[data-arrange-section="views"]').click();
    await arrange.locator('[data-arrange-save]').click();
    await expect(arrange).toHaveCount(0);
    await expect(page.getByRole('button', { name: `${saved.views}: Phone view`, exact: true })).toHaveCount(0);
    expect(await fits()).toBe(true);
  });

  test('a viewer keeps private views and an own layout, and cannot share', async ({ page }) => {
    test.slow();
    await page.setViewportSize(wide);
    await login(page, fixtures().users.viewer);
    await openInbox(page, '?filter=unread');
    await page.locator('[data-rail-add="views"]').click();
    await viewWindow(page).getByRole('textbox', { name: saved.nameLabel }).fill('Just looking');
    await expect(viewWindow(page).locator('[data-view-shared]')).toHaveCount(0);
    await viewWindow(page).locator('[data-view-save]').click();
    await expect(views(page).getByRole('button', { name: 'Just looking', exact: true })).toBeVisible();
    await page.locator('[data-arrange-open]').click();
    await page.locator('[data-arrange-section="tags"]').click();
    const put = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/inbox-layout'));
    await page.locator('[data-arrange-save]').click();
    expect((await put).ok()).toBe(true);
  });

  test('with the switch off the inbox asks for none of it and shows none of it', async ({ page }) => {
    test.slow();
    // The server's switch is on for the whole run, so its two answers are given as they are without it.
    await page.route('**/api/account/channels', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      delete body.findTools;
      return route.fulfill({ response, json: body });
    });
    await page.route('**/api/inbox/saved-filters', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const { saved_filters } = await response.json();
      return route.fulfill({ response, json: { saved_filters } });
    });
    const asked: string[] = [];
    page.on('request', (request) => {
      if (/inbox-layout|open-counts|search\/records/.test(request.url())) asked.push(request.url());
    });
    await page.setViewportSize(wide);
    await login(page, fixtures().users.agent);
    await openInbox(page, '?filter=unread');
    await page.locator('[data-rail-add="views"]').click();
    await expect(page.locator('[data-rail-create-name]')).toBeVisible();
    await expect(viewWindow(page)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.locator('[data-search-messages], [data-message-search]').first().click();
    const search = page.locator('[data-support-area="inbox.search"]');
    const answered = page.waitForResponse('**/api/inbox/search?*');
    await search.getByRole('searchbox').fill('hello');
    await answered;
    await expect(search.locator('[data-record-search]')).toHaveCount(0);
    await expect(page.locator('[data-arrange-open]')).toHaveCount(0);
    expect(asked).toEqual([]);
  });
});
