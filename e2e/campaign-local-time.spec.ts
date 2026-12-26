import { randomInt } from 'node:crypto';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';
import { pickOption } from './ui';

// Backlog 92 on screen: "Time of day" in the wizard's last step, and a campaign that waits for its people's own time, at 1440 and
// 320 pixels, light and dark. No worker runs here, so the waiting campaign is written to the database and nothing is ever sent.
// The number, template, list and people are this spec's own.

const WABA = 'localspec-waba';
const NUMBER = 'Local time shop';
const TEMPLATE = 'localspec_template';
const nameOf = (what: string) => `Localspec ${what} ${fixtures().runId}`;

async function db(sql: string, values: unknown[]) {
  const client = await testDatabase();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}
async function cleanUp() {
  const { accountA } = fixtures();
  await db("DELETE FROM jobs WHERE tenant_id=$1 AND payload->>'broadcastId' IN (SELECT id::text FROM broadcasts WHERE account_id=$1 AND template_name=$2)", [accountA, TEMPLATE]);
  await db('DELETE FROM broadcasts WHERE account_id=$1 AND template_name=$2', [accountA, TEMPLATE]);
  await db('DELETE FROM message_templates WHERE account_id=$1 AND name=$2', [accountA, TEMPLATE]);
  await db("DELETE FROM contact_lists WHERE account_id=$1 AND name LIKE 'Localspec %'", [accountA]);
  await db("DELETE FROM contacts WHERE account_id=$1 AND name LIKE 'Localspec %'", [accountA]);
  await db('DELETE FROM whatsapp_config WHERE account_id=$1 AND waba_id=$2', [accountA, WABA]);
}

let numberId = '';
let people: string[] = [];
test.beforeEach(async () => {
  test.setTimeout(300_000);
  await cleanUp();
  const { encrypt } = await import('../src/lib/whatsapp/encryption');
  const { accountA, users } = fixtures();
  for (const name of ['Other time shop', NUMBER]) [{ id: numberId }] = await db(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name,messaging_limit_tier)
    VALUES($1,$2,$3,$4,$5,'connected',$6,'TIER_250') RETURNING id`, [accountA, users.owner.id, `9${randomInt(1e10, 9e10)}`, WABA, encrypt('e2e-only-token'), name]);
  await db(`INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status,waba_id)
    VALUES($1,$2,$3,'Our new pieces are here','Marketing','en_US','APPROVED',$4)`, [accountA, users.owner.id, TEMPLATE, WABA]);
  const [{ id: list }] = await db('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [accountA, users.owner.id, nameOf('list')]);
  people = [];
  // India, the United Kingdom, and the United States, whose numbers do not tell the time zone.
  for (const [i, phone] of [`9198${randomInt(1e7, 9e7)}`, `4477${randomInt(1e7, 9e7)}`, `1628${randomInt(1e6, 9e6)}`].entries()) {
    const [{ id }] = await db('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountA, users.owner.id, nameOf(`person ${i}`), phone]);
    people.push(id);
    await db('INSERT INTO contact_list_members(account_id,list_id,contact_id) VALUES($1,$2,$3)', [accountA, list, id]);
  }
});
test.afterAll(cleanUp);

/** Both widths in light and dark: the page and an open dialog do not scroll sideways. The pictures are for a reader. */
async function look(page: Page, info: TestInfo, name: string, shown: Locator, tall = false) {
  await settled(page);
  for (const mode of ['light', 'dark']) for (const width of [320, 1440]) {
    // The app's own light and dark (Settings > Appearance), not the browser's.
    await page.evaluate((value) => { document.documentElement.dataset.mode = value; }, mode);
    await page.setViewportSize({ width, height: tall ? 2400 : width === 320 ? 720 : 900 });
    await expect.poll(() => page.evaluate(() => Math.max(document.documentElement.scrollWidth - window.innerWidth,
      ...[...document.querySelectorAll('[role=dialog], main')].map((el) => el.scrollWidth - el.clientWidth))), { message: `${name} at ${width}` }).toBeLessThanOrEqual(0);
    await shown.scrollIntoViewIfNeeded();
    await expect(shown).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`${name}-${mode}-${width}.png`), animations: 'disabled' });
  }
  await page.evaluate(() => { document.documentElement.dataset.mode = 'light'; });
}

test('the wizard: a time where each person is, what it means for whom, and the campaign it makes', async ({ page }, info) => {
  await login(page, fixtures().users.agent);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  await page.goto('/broadcasts/new');
  await page.getByRole('button', { name: new RegExp(TEMPLATE) }).click();
  await next.click();
  await page.getByRole('button', { name: /A list picked by hand/ }).click();
  await pickOption(page, page.locator('#audience-list'), new RegExp(nameOf('list')));
  await next.click();
  await next.click();
  await page.getByPlaceholder('e.g., Summer Promo').fill(nameOf('wizard'));

  // Without a daily limit first: the whole step fits a small phone, nothing is cut off.
  await pickOption(page, page.locator('#broadcast-send-from'), NUMBER);
  const later = page.getByRole('radio', { name: 'Schedule for later' });
  await look(page, info, 'time-no-limit', later, true);
  await page.setViewportSize({ width: 320, height: 2400 });
  expect(await page.evaluate(() => [...document.querySelectorAll('main [data-slot=segmented-control], main [data-slot=segmented-item], main [data-slot=input], main [data-slot=button]')].filter((el) => {
    const box = el.closest('.rounded-xl.border')?.getBoundingClientRect() ?? document.querySelector('main')!.getBoundingClientRect(), own = el.getBoundingClientRect();
    return own.width > 0 && (el.scrollWidth > el.clientWidth + 1 && el.tagName !== 'INPUT' || own.right > box.right || own.left < box.left);
  }).map((el) => el.outerHTML.slice(0, 160)))).toEqual([]);

  // With the number's own daily limit, whose note stands in the same step.
  // Another number and back, so that the page asks for the limit.
  await page.locator('#broadcast-send-from').click();
  await page.getByRole('option', { name: /Other time shop/ }).first().click();
  await db('INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,2)', [fixtures().accountA, numberId]);
  await pickOption(page, page.locator('#broadcast-send-from'), NUMBER);
  const field = page.getByTestId('campaign-send-time');
  const mode = field.locator('#campaign-send-time-mode');
  await expect(field).toContainText('Same moment for everyone');
  await expect(page.getByRole('switch', { name: /Quiet hours/ })).toBeVisible();
  await pickOption(page, mode, "Each person's local time");
  await expect(field.getByText(/For 1 person the number does not tell the time zone/)).toBeVisible();
  // Its own latest time replaces the campaign's window.
  await expect(page.getByRole('switch', { name: /Quiet hours/ })).toHaveCount(0);
  await look(page, info, 'time-local', field);
  await look(page, info, 'time-step', field, true);
  await pickOption(page, mode, "Each person's best time");
  await expect(field.getByText(/The hour a person writes to you most/)).toBeVisible();
  await look(page, info, 'time-best', field);
  await pickOption(page, mode, "Each person's local time");

  // Later: a day, not a time.
  await page.getByRole('radio', { name: 'Schedule for later' }).click();
  await expect(page.getByText('Everyone gets it at their own time on this day.')).toBeVisible();
  await look(page, info, 'time-later', field);
  await page.getByRole('radio', { name: 'Send now' }).click();

  await page.setViewportSize({ width: 1440, height: 900 });
  const send = page.getByRole('button', { name: 'Send campaign' });
  await expect(send).toBeEnabled();
  await send.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Each person gets it at 10:00 where they are, never at or after 20:00.')).toBeVisible();
  await look(page, info, 'time-confirm', dialog);
  await page.setViewportSize({ width: 1440, height: 900 });
  await dialog.getByRole('button', { name: 'Send campaign' }).click();
  await expect(page).toHaveURL(/\/broadcasts\/[0-9a-f-]{36}$/);
  expect(await db('SELECT send_time_mode, local_start, local_latest, send_window_start FROM broadcasts WHERE account_id=$1 AND name=$2', [fixtures().accountA, nameOf('wizard')]))
    .toEqual([{ send_time_mode: 'local', local_start: 600, local_latest: 1200, send_window_start: null }]);
});

test('a campaign that waits for its people says when it goes on and cannot be hurried; a scheduled one shows its day', async ({ page }, info) => {
  const { accountA, users } = fixtures();
  const add = async (name: string, status: string, extra: string) => (await db(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,total_recipients,sent_count,
      whatsapp_config_id,send_time_mode,local_start,local_latest,${extra.split('=')[0]}) VALUES($1,$2,$3,$4,'en_US',$5,3,0,$6,'local',600,1200,${extra.split('=')[1]}) RETURNING id`,
  [accountA, users.owner.id, nameOf(name), TEMPLATE, status, numberId]))[0].id as string;
  const waits = await add('waits', 'sending', "waiting_until,waiting_reason=(((now() AT TIME ZONE 'Asia/Kolkata')::date + 1) + time '10:00') AT TIME ZONE 'Asia/Kolkata','local_time'");
  const retries = await add('retries', 'sending', "waiting_until,waiting_reason=now() + interval '1 hour','retry'");
  const planned = await add('planned', 'scheduled', "scheduled_at=((now() AT TIME ZONE 'Asia/Kolkata')::date + 3)::timestamp AT TIME ZONE 'Asia/Kolkata'");
  for (const contact of people) for (const id of [waits, retries, planned])
    await db("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,send_after) VALUES($1,$2,$3,'pending',now() + interval '1 day')", [accountA, id, contact]);

  await login(page, users.agent);
  await page.goto('/broadcasts');
  const row = page.getByRole('listitem').filter({ hasText: nameOf('waits') });
  await expect(row.getByText(/^Goes on tomorrow at/)).toBeVisible();
  // Only the day: 00:00 would look like a time everybody gets it at.
  await expect(page.getByRole('listitem').filter({ hasText: nameOf('planned') })).not.toContainText(/12:00|00:00/);
  await row.getByRole('button', { name: /^More actions/ }).click();
  await expect(page.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Go on now' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Nobody's own time leaves the server (it can show when a person usually writes).
  const bodies: string[] = [];
  page.on('response', async (response) => { if (response.url().includes('/api/data')) bodies.push(await response.text().catch(() => '')); });
  await page.goto(`/broadcasts/${waits}`);
  const card = page.getByTestId('campaign-waits');
  await expect(card.getByText('The next people get it when it is their time where they are.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Go on now' })).toHaveCount(0);
  await expect(page.getByText('This campaign stopped part-way')).toHaveCount(0);
  await look(page, info, 'campaign-waits', card);
  expect(bodies.join('')).not.toContain('send_after');

  // One that could not send says when it tries again instead of "stopped part-way", and can be hurried.
  await page.goto(`/broadcasts/${retries}`);
  await expect(card.getByText(/^Next try: /)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Go on now' })).toBeVisible();
  await expect(page.getByText('This campaign stopped part-way')).toHaveCount(0);
  await look(page, info, 'campaign-retries', card);

  await page.goto(`/broadcasts/${planned}`);
  const when = page.getByText('Each person gets it at 10:00 where they are, never at or after 20:00.');
  await expect(when).toBeVisible();
  await look(page, info, 'campaign-planned', when);
});
