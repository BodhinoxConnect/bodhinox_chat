import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 316: two versions of a flow under Analytics > Campaigns, at 320 and 1440 pixels, light and dark, with the keyboard, a goal
// that stays in the address, and the download. The figures themselves are flow-report.integration.test.ts.

const FLOW = 'Flow versions spec, orders and appointments';
const LONG = 'ask_for_the_preferred_appointment_date_and_time';
let flow = '';

async function db(run: (q: (sql: string, values?: unknown[]) => Promise<{ id: string }[]>) => Promise<void>) {
  const client = await testDatabase();
  try {
    await run(async (sql, values) => (await client.query(sql, values)).rows);
  } finally {
    await client.end();
  }
}
const cleanUp = () => db(async (q) => {
  await q('DELETE FROM flows WHERE account_id=$1 AND name=$2', [fixtures().accountA, FLOW]);
  await q("DELETE FROM conversion_event_types WHERE account_id=$1 AND name='=Spec bought'", [fixtures().accountA]);
});

test.beforeAll(async () => {
  await cleanUp();
  await db(async (q) => {
    const { accountA, users } = fixtures();
    [{ id: flow }] = await q("INSERT INTO flows(account_id,user_id,name,trigger_type,status) VALUES($1,$2,$3,'keyword','active') RETURNING id", [accountA, users.owner.id, FLOW]);
    const versions: string[] = [];
    for (const [i, last] of ['old_offer', 'pay'].entries()) {
      const nodes = ['start', LONG, last, ...Array.from({ length: 12 }, (_, n) => `later_${n}`)].map((node_key) => ({ node_key, node_type: 'send_message', config: {} }));
      versions.push((await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,fallback_policy,channel_scope,nodes)
        VALUES($1,$2,$3,'keyword','{}','{}','whatsapp',$4) RETURNING id`, [accountA, flow, i + 1, JSON.stringify(nodes)]))[0].id);
    }
    await q('UPDATE flows SET published_version_id=$1 WHERE id=$2', [versions[1], flow]);
    const [event] = await q("INSERT INTO conversion_event_types(account_id,name) VALUES($1,'=Spec bought') RETURNING id", [accountA]);
    for (const [version, count, last] of [[versions[0], 6, 'old_offer'], [versions[1], 4, 'pay'], [null, 1, 'start']] as const) {
      await q(`WITH r AS (INSERT INTO flow_runs(account_id,flow_id,user_id,status,flow_version_id,started_at)
          SELECT $1, $2, $3, CASE WHEN i = 1 THEN 'failed' ELSE 'completed' END, $4, now() - interval '2 days' FROM generate_series(1, $5::int) i RETURNING id, account_id, started_at, status),
        e AS (INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,created_at)
          SELECT account_id, id, 'node_entered', k, started_at + interval '90 seconds' FROM r, unnest(ARRAY['start', $6]) k WHERE k = 'start' OR status = 'completed' RETURNING id)
        INSERT INTO conversion_event_log(account_id,event_type_id,flow_run_id,node_key,channel,occurred_at)
          SELECT account_id, $7, id, 'pay', 'whatsapp', started_at + interval '1 hour' FROM r WHERE status = 'completed'`,
      [accountA, flow, users.owner.id, version, count, last, event.id]);
    }
  });
});
test.afterAll(cleanUp);

const block = (page: Page) => page.getByRole('region', { name: 'Versions side by side' });
const table = (page: Page, name: string) => block(page).getByRole('table', { name, exact: true });
const row = (page: Page, name: string, text: string) => table(page, name).getByRole('row').filter({ hasText: text });
async function choose(page: Page, name: string, option: string) {
  await page.getByRole('combobox', { name, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test('compares two versions at both widths, light and dark', async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.viewer);
  for (const { width, scheme } of [{ width: 1440, scheme: 'light' }, { width: 1440, scheme: 'dark' }, { width: 320, scheme: 'light' }, { width: 320, scheme: 'dark' }] as const) {
    await page.setViewportSize({ width, height: width === 320 ? 7000 : 3600 });
    await page.evaluate((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    await page.goto('/analytics/campaigns');
    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
    await expect(block(page)).toHaveCount(0);
    await choose(page, 'Flow', FLOW);
    await expect(row(page, 'Results, Version 2 · Live', 'Completed')).toContainText('75%');
    await expect(row(page, 'Results, Version 1', 'Completed')).toContainText('83%');
    await expect(row(page, 'Steps reached, Version 2 · Live', 'old_offer')).toContainText('Only in: Version 1');
    const [first, second] = await Promise.all(['Results, Version 2 · Live', 'Results, Version 1'].map(async (name) => (await table(page, name).boundingBox())!));
    if (width === 320) expect(second.y).toBeGreaterThan(first.y + first.height);
    else expect(second.y).toBe(first.y);
    // Every column of the compared versions is in view; only the list of all versions may scroll in its own box.
    for (const name of ['Results, Version 1', 'Steps reached, Version 1', 'Steps reached, Version 2 · Live'])
      expect(await table(page, name).evaluate((e) => e.parentElement!.scrollWidth <= e.parentElement!.clientWidth), name).toBe(true);
    expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('main')].every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);
    await block(page).screenshot({ path: testInfo.outputPath(`flow-versions-${width}-${scheme}.png`) });
  }
});

test('the goal stays in the address, everything works with the keyboard, and the rows download', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.viewer);
  await page.goto('/analytics/campaigns');
  await choose(page, 'Flow', FLOW);
  const goal = page.getByRole('combobox', { name: 'Goal', exact: true });
  await goal.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('=Spec');
  await page.keyboard.press('Enter');
  await expect(row(page, 'Results, Version 2 · Live', 'Reached the goal')).toContainText('75%');
  await expect(row(page, 'Results, Version 2 · Live', 'Middle time')).toContainText('1h 0m');
  await choose(page, 'Second version', 'Without a version');
  await expect(row(page, 'Results, Without a version', 'Failed')).toContainText('100%');
  await expect(page).toHaveURL(new RegExp(`flow=${flow}&version=[0-9a-f-]+&with=none&goal=event%3A`));

  await page.reload();
  await expect(row(page, 'Results, Without a version', 'Reached the goal')).toContainText('0%');
  await expect(goal).toContainText('=Spec bought');
  await block(page).getByRole('button', { name: /^Show all/ }).first().press('Enter');
  await expect(row(page, 'Steps reached, Version 2 · Live', 'later_11')).toBeVisible();

  const waiting = page.waitForEvent('download');
  await block(page).getByRole('button', { name: 'Export CSV' }).press('Enter');
  const file = await waiting;
  expect(file.suggestedFilename()).toMatch(/^flow-versions-spec-orders-and-appointments-versions-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.csv$/);
  const text = fs.readFileSync(await file.path(), 'utf8');
  expect(text).toContain("Version 2,Goal,'=Spec bought,3,75.0%,3600,");

  // An address with a version that is not there: trying again shows the report without it.
  await page.goto(`/analytics/campaigns?flow=${flow}&version=00000000-0000-4000-8000-000000000000`);
  await block(page).getByRole('button', { name: /try again|retry/i }).click();
  await expect(row(page, 'Results, Version 2 · Live', 'Completed')).toContainText('75%');
  await choose(page, 'Flow', 'All flows');
  await expect(page).toHaveURL(/\/analytics\/campaigns$/);

  // A flow that is not here: trying again goes back to all flows.
  await page.goto('/analytics/campaigns?flow=00000000-0000-4000-8000-000000000000');
  await block(page).getByRole('button', { name: /try again|retry/i }).click();
  await expect(page.getByRole('combobox', { name: 'Flow', exact: true })).toContainText('All flows');
  await expect(block(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/analytics\/campaigns$/);
});
