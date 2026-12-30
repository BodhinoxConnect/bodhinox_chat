import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 319: Analytics > Sales in a browser, at 320 and 1440 pixels, light and dark. The figures themselves are
// sales.integration.test.ts; here two people, two currencies, a lost lead, a deleted stage and a lead with a gap in its history.

const LONG = 'Maximiliana Featherstonehaugh-Constantinopoulos';
const PIPELINE = 'Sales spec, homes and commercial property of the northern region';
const EMPTY = 'Sales spec, empty';
const DAY = 86_400_000;
let before: { id: string; full_name: string } | undefined;

async function db(run: (q: (sql: string, values?: unknown[]) => Promise<{ id: string; full_name: string }[]>) => Promise<void>) {
  const client = await testDatabase();
  try {
    await run(async (sql, values) => (await client.query(sql, values)).rows);
  } finally {
    await client.end();
  }
}

const cleanUp = () => db(async (q) => {
  const { accountA } = fixtures();
  await q('DELETE FROM deals WHERE account_id=$1 AND pipeline_id IN (SELECT id FROM pipelines WHERE account_id=$1 AND name=ANY($2))', [accountA, [PIPELINE, EMPTY]]);
  await q('DELETE FROM pipelines WHERE account_id=$1 AND name=ANY($2)', [accountA, [PIPELINE, EMPTY]]);
  if (before) await q('UPDATE profiles SET full_name=$2 WHERE id=$1', [before.id, before.full_name]);
});

test.beforeAll(async () => {
  await cleanUp();
  await db(async (q) => {
    const { accountA, users } = fixtures();
    const profile = async (user: string) => (await q('SELECT id, full_name FROM profiles WHERE user_id=$1', [user]))[0];
    const admin = await profile(users.admin.id), agent = await profile(users.agent.id);
    before = agent;
    await q('UPDATE profiles SET full_name=$2 WHERE id=$1', [agent.id, LONG]);
    const pipeline = async (name: string) => (await q('INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [accountA, users.owner.id, name]))[0].id;
    const main = await pipeline(PIPELINE);
    await pipeline(EMPTY);
    const [first, second, gone] = await Promise.all(['New', 'Waiting for the signed agreement and the deposit', 'Gone'].map(async (name, i) =>
      (await q('INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1,$2,$3,$4) RETURNING id', [accountA, main, name, i]))[0].id));
    const lead = async (status: string, owner: string | null, value: number, currency: string, stage = first) => {
      const id = randomUUID();
      await q(`INSERT INTO deals(id,account_id,user_id,pipeline_id,stage_id,title,value,currency,status,assigned_to,created_at,contact_id)
        VALUES($1,$2,$3,$4,$5,'Sales spec',$6,$7,$8,$9,$10,$11)`, [id, accountA, users.owner.id, main, stage, value, currency, status, owner, new Date(Date.now() - 3 * DAY), fixtures().contact.id]);
      return id;
    };
    await lead('won', agent.id, 12_345_678, 'INR');
    await lead('won', agent.id, 2500, 'USD');
    await lead('lost', agent.id, 10, 'INR');
    await lead('won', admin.id, 400, 'INR');
    await lead('lost', null, 10, 'INR');
    const moved = await lead('open', null, 0, 'INR', gone);
    await q('UPDATE deals SET stage_id=$2 WHERE id=$1', [moved, second]);
    await q('DELETE FROM pipeline_stages WHERE id=$1', [gone]);
    // Moved back without its event, so the history does not lead to the stage it is in.
    const gap = await lead('open', null, 0, 'INR');
    await q('UPDATE deals SET stage_id=$2 WHERE id=$1', [gap, second]);
    await q('BEGIN');
    await q('SET LOCAL session_replication_role = replica');
    await q('UPDATE deals SET stage_id=$2 WHERE id=$1', [gap, first]);
    await q('COMMIT');
  });
});
test.afterAll(cleanUp);

const section = (page: Page, title: string) => page.locator('section').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const row = (page: Page, title: string, name: string) => section(page, title).getByRole('row').filter({ hasText: name });
const picker = (page: Page) => page.getByRole('combobox', { name: 'Pipeline', exact: true });

async function pick(page: Page, name: string) {
  await picker(page).click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(picker(page)).toContainText(name);
}

const noSideways = async (page: Page) =>
  expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('main')].every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);

/** How often the element with the focus shows it: one ring or outline, or the blue edge alone on a field. */
const rings = (page: Page) => page.evaluate(() => {
  const css = getComputedStyle(document.activeElement!);
  const seen = (color: string) => !/rgba\(0, 0, 0, 0\)|\/ 0\)/.test(color);
  const drawn = css.boxShadow.split(/,(?![^(]*\))/).filter((s) => /0px 0px 0px [1-9]/.test(s) && seen(s)).length
    + (css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0 && seen(css.outlineColor) ? 1 : 0);
  const probe = document.body.appendChild(document.createElement('i'));
  probe.style.color = 'var(--ring)';
  const edge = parseFloat(css.borderTopWidth) > 0 && css.borderTopColor === getComputedStyle(probe).color;
  probe.remove();
  return drawn || Number(edge);
});

test('an admin sees everyone, at both widths, light and dark, and downloads the tables', async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.admin);
  for (const { width, scheme } of [{ width: 1440, scheme: 'light' }, { width: 1440, scheme: 'dark' }, { width: 320, scheme: 'light' }, { width: 320, scheme: 'dark' }] as const) {
    await page.setViewportSize({ width, height: width === 320 ? 3000 : 1700 });
    // The app keeps its own light or dark choice in the browser.
    await page.evaluate((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    await page.goto('/analytics/sales');
    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
    await pick(page, PIPELINE);
    await expect(row(page, 'Won by person', LONG)).toBeVisible();
    await expect(row(page, 'Won by person', 'E2E admin')).toBeVisible();
    await expect(row(page, 'Won by person', 'Unassigned')).toBeVisible();
    await expect(section(page, 'How far leads got').getByText('Not known')).toBeVisible();
    await expect(row(page, 'Time in each stage', 'Deleted stage')).toBeVisible();
    await noSideways(page);
    await page.screenshot({ path: testInfo.outputPath(`sales-${width}-${scheme}.png`) });
  }

  const csv = async (title: string) => {
    const [file] = await Promise.all([page.waitForEvent('download'), section(page, title).getByRole('button', { name: 'Export CSV' }).click()]);
    return { name: file.suggestedFilename(), lines: fs.readFileSync(await file.path(), 'utf8').replace('\uFEFF', '').trim().split('\r\n') };
  };
  const people = await csv('Won by person');
  expect(people.name).toMatch(/^sales-people-sales-spec-homes-and-commerci-[0-9a-f]{8}-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.csv$/);
  expect(people.lines).toEqual(['Member,Leads won,Value (INR),Value (USD),Leads lost,Win rate', `${LONG},2,12345678,2500,1,67%`, 'E2E admin,1,400,0,0,100%', 'Unassigned,0,0,0,1,0%']);
  const stages = await csv('Time in each stage');
  expect(stages.name).toMatch(/^sales-stages-/);
  expect(stages.lines[1]).toBe('New,5,0,,0,5');
  expect(stages.lines[3]).toMatch(/^Deleted stage,1,1,\d+,0,0$/);
  expect(stages.lines[4]).toBe('Not known,1,,,,');
});

test('an agent sees only their own won and lost leads', async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  await login(page, fixtures().users.agent);
  await page.goto('/analytics/sales');
  await pick(page, PIPELINE);
  await expect(page.getByText('You see your own won and lost leads.')).toBeVisible();
  await expect(row(page, 'Won by person', LONG)).toBeVisible();
  // The heading and one person.
  await expect(section(page, 'Won by person').getByRole('row')).toHaveCount(2);
  await expect(page.getByText('E2E admin')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('sales-agent.png') });
});

test('no data, too many leads and the keyboard', async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.admin);
  await page.goto('/analytics/sales');
  await pick(page, PIPELINE);
  await expect(row(page, 'Won by person', LONG)).toBeVisible();

  // Every stop on the page shows the focus once.
  const area = page.locator('[data-support-area="analytics.sales"]');
  await picker(page).focus();
  // Come in with the keyboard: a focus set by the test after a click shows no ring.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  let stops = 0;
  do {
    await expect.poll(() => rings(page), { message: await page.evaluate(() => document.activeElement!.outerHTML.slice(0, 200)) }).toBe(1);
    stops += 1;
    await page.keyboard.press('Tab');
  } while (await area.evaluate((e) => e.contains(document.activeElement)) && stops < 60);
  // The picker, two downloads and the sorting of six and six columns at least.
  expect(stops).toBeGreaterThanOrEqual(15);
  const sort = section(page, 'Won by person').getByRole('button', { name: 'Leads lost' });
  await sort.focus();
  await page.keyboard.press('Enter');
  await expect(section(page, 'Won by person').getByRole('columnheader', { name: 'Leads lost' })).toHaveAttribute('aria-sort', 'descending');
  await page.screenshot({ path: testInfo.outputPath('sales-focus.png') });
  const download = page.waitForEvent('download');
  await section(page, 'Won by person').getByRole('button', { name: 'Export CSV' }).focus();
  await page.keyboard.press('Enter');
  await download;

  await picker(page).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('option', { name: EMPTY, exact: true })).toBeVisible();
  await page.keyboard.type(EMPTY);
  await page.keyboard.press('Enter');
  await expect(picker(page)).toContainText(EMPTY);
  await expect(page.getByText('No leads were won or lost in this period')).toBeVisible();
  // A page opened at the size: the menu of the other size slides away for a moment after a change of width.
  const open = async (width: number, scheme: string) => {
    await page.setViewportSize({ width, height: 1400 });
    await page.evaluate((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
  };
  const looks = [[1440, 'light'], [320, 'dark']] as const;
  for (const [width, scheme] of looks) {
    await open(width, scheme);
    await pick(page, EMPTY);
    await expect(page.getByText('No leads were won or lost in this period')).toBeVisible();
    await noSideways(page);
    await page.screenshot({ path: testInfo.outputPath(`sales-empty-${width}.png`) });
  }

  // 20,000 leads are too many to add here, so the server's answer is given by the test.
  await page.route('**/api/analytics/sales?*', (route) => route.fulfill({ status: 400, json: { error: 'Too many', code: 'range_too_long', pipelines: [{ id: randomUUID(), name: PIPELINE }, { id: randomUUID(), name: EMPTY }] } }));
  for (const [width, scheme] of looks) {
    await open(width, scheme);
    await expect(page.getByText('Too many leads for one report. Choose a shorter period.')).toBeVisible();
    await expect(picker(page)).toContainText('Sales spec, homes');
    await noSideways(page);
    await page.screenshot({ path: testInfo.outputPath(`sales-too-many-${width}.png`) });
  }

  // Any other refusal is the general error, not a matter of too many leads.
  await page.unroute('**/api/analytics/sales?*');
  await page.route('**/api/analytics/sales?*', (route) => route.fulfill({ status: 400, json: { error: 'Range is in the future' } }));
  await page.reload();
  await expect(page.getByText('This report could not be loaded.').first()).toBeVisible();
  await expect(page.getByText('Too many leads for one report.')).toHaveCount(0);
});
