import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 318: the inbox reports below Analytics > Conversations in a browser, at 320 and 1440 pixels, light and dark. The figures
// themselves are inbox-reports.integration.test.ts; here 30 chats closed without an answer, the tick boxes, assign and label.

const LONG = 'Maximiliana Featherstonehaugh-Constantinopoulos';
const LABEL = 'Reports spec: call back';
const COUNT = 30;
const chats = Array.from({ length: COUNT }, () => randomUUID());

async function db<T>(run: (q: (sql: string, values?: unknown[]) => Promise<Record<string, string>[]>) => Promise<T>) {
  const client = await testDatabase();
  try {
    return await run(async (sql, values) => (await client.query(sql, values)).rows);
  } finally {
    await client.end();
  }
}

const cleanUp = () => db(async (q) => {
  const { accountA } = fixtures();
  await q('DELETE FROM conversation_labels WHERE account_id=$1 AND name=$2', [accountA, LABEL]);
  await q("DELETE FROM conversations WHERE account_id=$1 AND contact_id IN (SELECT id FROM contacts WHERE account_id=$1 AND name LIKE 'Reports spec%')", [accountA]);
  await q("DELETE FROM contacts WHERE account_id=$1 AND name LIKE 'Reports spec%'", [accountA]);
});

test.beforeAll(async () => {
  await cleanUp();
  await db(async (q) => {
    const { accountA, users } = fixtures();
    const config = (await q('SELECT id FROM whatsapp_config WHERE account_id=$1 LIMIT 1', [accountA]))[0]?.id ?? null;
    await q("INSERT INTO conversation_labels(account_id,name,color) VALUES($1,$2,'red')", [accountA, LABEL]);
    // Without the triggers that would date the messages and open the chats again.
    await q('BEGIN');
    await q('SET LOCAL session_replication_role = replica');
    for (const [i, id] of chats.entries()) {
      const contact = randomUUID(), at = new Date(Date.now() - (i + 2) * 3_600_000);
      await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)',
        [contact, accountA, users.owner.id, `Reports spec ${String(i).padStart(2, '0')} ${i ? '' : LONG}`.trim(), `91972000${String(i).padStart(4, '0')}`]);
      await q(`INSERT INTO conversations(id,account_id,user_id,contact_id,channel,whatsapp_config_id,assigned_agent_id,created_at,resolved_at,lifecycle_state,status)
        VALUES($1,$2,$3,$4,'whatsapp',$5,$6,$7,$8,'resolved','closed')`, [id, accountA, users.owner.id, contact, config, i % 2 ? null : users.agent.id, at, new Date(at.getTime() + 1_800_000)]);
      for (const [sender, minute, price] of [['customer', 0, null], ['bot', 1, 'free_customer_service'], ['bot', 2, 'regular']] as const)
        await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id,created_at,pricing_category,pricing_type,pricing_billable)
          VALUES($1,$2,$3,'text','Reports spec','delivered',$4,$5,$6,$7,$8)`,
        [accountA, id, sender, `wamid.${randomUUID()}`, new Date(at.getTime() + minute * 60_000), price && 'service', price, price && price === 'regular']);
    }
    await q('COMMIT');
  });
});
test.afterAll(cleanUp);

const area = (page: Page) => page.locator('[data-support-area="analytics.inbox-reports"]');
const section = (page: Page, title: string) => area(page).locator('section').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const unanswered = (page: Page) => section(page, 'Closed without an answer');
const box = (page: Page, i: number) => unanswered(page).getByRole('checkbox', { name: new RegExp(`Select Reports spec ${String(i).padStart(2, '0')}`) });

/** Scrolls to the reports, which load only then. */
const reach = (page: Page) => area(page).evaluate((e) => e.scrollIntoView());

/** Nothing scrolls sideways, and no text of the reports is cut off. */
async function fits(page: Page) {
  expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('main')].every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);
  expect(await area(page).evaluate((root) => [...root.querySelectorAll('*')].filter((e) => getComputedStyle(e).overflowX !== 'visible' && e.clientWidth > 1 && e.scrollWidth > e.clientWidth + 1)
    .map((e) => e.outerHTML.slice(0, 160)))).toEqual([]);
}

/** How often the element with the focus shows it: one ring or outline. */
const rings = (page: Page) => page.evaluate(() => {
  const css = getComputedStyle(document.activeElement!);
  const seen = (color: string) => !/rgba\(0, 0, 0, 0\)|\/ 0\)/.test(color);
  // A ring with an offset is drawn as two shadows, the inner one in the colour of the page.
  const drawn = css.boxShadow.split(/,(?![^(]*\))/).filter((s) => /0px 0px 0px [1-9]/.test(s) && seen(s));
  const offset = css.getPropertyValue('--tw-ring-offset-width').trim();
  return (drawn.length > 1 && offset && offset !== '0px' ? 1 : drawn.length) + (css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0 && seen(css.outlineColor) ? 1 : 0);
});

test('an admin sees the figures at both widths, light and dark, and downloads the tables', async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.admin);
  for (const { width, scheme } of [{ width: 1440, scheme: 'light' }, { width: 1440, scheme: 'dark' }, { width: 320, scheme: 'light' }, { width: 320, scheme: 'dark' }] as const) {
    // Tall enough for the whole page: it scrolls inside the window.
    await page.setViewportSize({ width, height: width === 320 ? 9000 : 4600 });
    await page.evaluate((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    await page.goto('/analytics/conversations');
    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
    await expect(box(page, 0)).toBeVisible();
    for (const title of ['After hours', 'Messages by kind', '24-hour window', 'Charged or free', 'By number']) await expect(section(page, title)).toBeVisible();
    await expect(section(page, 'Charged or free').getByText('Reply to a customer')).toBeVisible();
    await fits(page);
    await area(page).screenshot({ path: testInfo.outputPath(`inbox-${width}-${scheme}.png`), animations: 'disabled' });
  }
  for (const [title, name, head] of [['By number', /^inbox-numbers-/, 'Number,Messages received,'], ['Closed without an answer', /^closed-without-an-answer-/, 'Customer,Person,Number,Closed at']] as const) {
    const [file] = await Promise.all([page.waitForEvent('download'), section(page, title).getByRole('button', { name: 'Export CSV' }).click()]);
    const text = fs.readFileSync(await file.path(), 'utf8');
    expect(file.suggestedFilename()).toMatch(name);
    expect(text.replace('\uFEFF', '').startsWith(head)).toBe(true);
    expect(text).not.toContain('91972000');
  }
});

test('the keyboard ticks, labels and assigns; more chats than are shown ask first', async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.admin);
  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.goto('/analytics/conversations');
  await reach(page);
  await expect(box(page, 0)).toBeVisible();
  const labelled = () => db(async (q) => (await q('SELECT l.conversation_id AS id FROM conversation_label_links l JOIN conversation_labels c ON c.id=l.label_id WHERE c.account_id=$1 AND c.name=$2', [fixtures().accountA, LABEL])).map((row) => row.id));

  // Every stop shows the focus once.
  const actions = unanswered(page).getByRole('group');
  const button = (name: string) => actions.getByRole('button', { name, exact: true });
  await expect(button('Label')).toBeDisabled();
  await section(page, 'By number').getByRole('button', { name: 'Export CSV' }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  let stops = 0;
  do {
    await expect.poll(() => rings(page), { message: await page.evaluate(() => document.activeElement!.outerHTML.slice(0, 200)) }).toBe(1);
    stops += 1;
    await page.keyboard.press('Tab');
  } while (await area(page).evaluate((e) => e.contains(document.activeElement)) && stops < 90);
  // Two downloads, the sorting of six and four columns, "Select all", 25 rows with a box and a link, and "Show all".
  expect(stops).toBeGreaterThanOrEqual(60);

  await box(page, 0).focus();
  await page.keyboard.press('Space');
  await expect(actions.getByText('1 selected')).toBeVisible();
  await button('Label').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: LABEL })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('inbox-label-menu.png') });
  await page.keyboard.type(LABEL);
  await page.keyboard.press('Enter');
  await expect(page.getByText('1 conversation updated')).toBeVisible();
  expect(await labelled()).toEqual([chats[0]]);
  await expect(actions.getByText('Select all')).toBeVisible();
  await expect(actions.getByRole('checkbox')).toBeFocused();

  // Everything on the list, also the rows behind "Show all": asked first.
  await page.keyboard.press('Space');
  await expect(actions.getByText(/^\d+ selected$/)).toBeVisible();
  await button('Label').click();
  await page.getByRole('menuitem', { name: LABEL }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(/Label \d+ conversations\?/);
  await page.screenshot({ path: testInfo.outputPath('inbox-confirm.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(await labelled()).toHaveLength(1);

  // Assigned chats name their person when the list was read again.
  await actions.getByRole('checkbox').click();
  if (await actions.getByText(/selected$/).count()) await actions.getByRole('checkbox').click();
  await box(page, 1).click();
  await button('Assign').click();
  await page.getByRole('menuitem', { name: 'E2E admin' }).click();
  await expect(unanswered(page).getByRole('row').filter({ hasText: 'Reports spec 01' })).toContainText('E2E admin');
  expect(await db(async (q) => (await q('SELECT assigned_agent_id AS id FROM conversations WHERE id=$1', [chats[1]]))[0].id)).toBe(fixtures().users.admin.id);
});

test('a viewer sees the list without tick boxes, and a long period is answered in words', async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.viewer);
  await page.setViewportSize({ width: 320, height: 1200 });
  const asked: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/api/analytics/')) asked.push(new URL(request.url()).pathname.replace('/api/analytics/', '')); });
  const figures = page.waitForResponse('**/api/analytics/trends?**');
  await page.goto('/analytics/conversations');
  // The heavy reports are asked for only when the section is reached, the list after the figures.
  expect((await figures).status()).toBe(200);
  await expect(area(page)).toBeAttached();
  expect(asked.filter((path) => path.startsWith('inbox-reports'))).toEqual([]);
  await reach(page);
  await expect(unanswered(page).getByRole('link', { name: /Reports spec 01/ })).toBeVisible();
  await expect(unanswered(page).getByRole('checkbox')).toHaveCount(0);
  await expect(unanswered(page).getByRole('button', { name: 'Assign' })).toHaveCount(0);
  expect(asked.filter((path) => path.startsWith('inbox-reports'))).toEqual(['inbox-reports', 'inbox-reports/unanswered']);
  // A busy server is said in words, and "Retry" asks again.
  let busy = true;
  await page.route('**/api/analytics/inbox-reports?**', (route) => busy ? route.fulfill({ status: 503, json: { error: 'busy', code: 'busy' } }) : route.continue());
  await page.reload();
  await reach(page);
  await expect(area(page).getByText('The server is busy with other reports. Try again in a moment.')).toBeVisible();
  await fits(page);
  await page.screenshot({ path: testInfo.outputPath('inbox-busy.png') });
  busy = false;
  await area(page).getByRole('button').click();
  await expect(unanswered(page).getByRole('link', { name: /Reports spec 01/ })).toBeVisible();
  // The server's own answer for a longer period.
  await page.route('**/api/analytics/inbox-reports**', (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('preset', 'custom');
    url.searchParams.set('from', '2026-01-01');
    url.searchParams.set('to', '2026-06-30');
    return route.continue({ url: url.toString() });
  });
  await page.reload();
  await reach(page);
  await expect(area(page).getByText('These reports cover up to 90 days. Pick a shorter period.')).toBeVisible();
  await fits(page);
  await page.screenshot({ path: testInfo.outputPath('inbox-too-long.png') });
});
