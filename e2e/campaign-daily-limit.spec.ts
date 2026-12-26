import { randomInt } from 'node:crypto';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';
import { pickOption } from './ui';

// Backlog 79 on screen: the daily limit of a number, the days in the wizard, and a campaign that waits, at 1440 and 320 pixels,
// light and dark. No worker runs here, so the waiting campaign is written to the database and nothing is ever sent. The numbers,
// template, list and people are this spec's own: a limit on a shared number would change other specs' campaigns.

const WABA = 'limitspec-waba';
const NUMBER = 'Limit shop';
const TEMPLATE = 'limitspec_template';
const ZONE = 'Asia/Kolkata';
const nameOf = (what: string) => `Limitspec ${what} ${fixtures().runId}`;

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
  await db("DELETE FROM contact_lists WHERE account_id=$1 AND name LIKE 'Limitspec %'", [accountA]);
  await db("DELETE FROM contacts WHERE account_id=$1 AND name LIKE 'Limitspec %'", [accountA]);
  await db('DELETE FROM whatsapp_config WHERE account_id=$1 AND waba_id=$2', [accountA, WABA]);
}

let numberId = '';
let people: string[] = [];
test.beforeEach(async () => {
  test.setTimeout(300_000);
  await cleanUp();
  const { encrypt } = await import('../src/lib/whatsapp/encryption');
  const { accountA, users } = fixtures();
  for (const name of ['Other limit shop', NUMBER])
    [{ id: numberId }] = await db(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name,messaging_limit_tier)
      VALUES($1,$2,$3,$4,$5,'connected',$6,'TIER_250') RETURNING id`, [accountA, users.owner.id, `9${randomInt(1e10, 9e10)}`, WABA, encrypt('e2e-only-token'), name]);
  await db(`INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status,waba_id)
    VALUES($1,$2,$3,'Our new pieces are here','Marketing','en_US','APPROVED',$4)`, [accountA, users.owner.id, TEMPLATE, WABA]);
  const [{ id: list }] = await db('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [accountA, users.owner.id, nameOf('list')]);
  people = [];
  for (const i of [1, 2, 3]) {
    const [{ id }] = await db('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountA, users.owner.id, nameOf(`person ${i}`), `1628${randomInt(1e6, 9e6)}`]);
    people.push(id);
    await db('INSERT INTO contact_list_members(account_id,list_id,contact_id) VALUES($1,$2,$3)', [accountA, list, id]);
  }
});
test.afterAll(cleanUp);

const setLimit = (perDay: number) => db(`INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,$3)
  ON CONFLICT (account_id,whatsapp_config_id) DO UPDATE SET per_day=EXCLUDED.per_day`, [fixtures().accountA, numberId, perDay]);
const limits = () => db('SELECT per_day FROM campaign_number_limits WHERE whatsapp_config_id=$1', [numberId]);

/** Both widths in light and dark: the page and an open dialog do not scroll sideways. The pictures are for a reader. */
async function look(page: Page, info: TestInfo, name: string, shown: Locator) {
  await settled(page);
  for (const mode of ['light', 'dark']) for (const width of [320, 1440]) {
    // The app's own light and dark (Settings > Appearance), not the browser's.
    await page.evaluate((value) => { document.documentElement.dataset.mode = value; }, mode);
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    await expect.poll(() => page.evaluate(() => Math.max(document.documentElement.scrollWidth - window.innerWidth,
      ...[...document.querySelectorAll('[role=dialog], main')].map((el) => el.scrollWidth - el.clientWidth))), { message: `${name} at ${width}` }).toBeLessThanOrEqual(0);
    await shown.scrollIntoViewIfNeeded();
    await expect(shown).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`${name}-${mode}-${width}.png`), animations: 'disabled' });
  }
  await page.evaluate(() => { document.documentElement.dataset.mode = 'light'; });
}

test('an admin sets, changes and removes the limit with the keyboard; an agent only sees it', async ({ page }, info) => {
  await login(page, fixtures().users.admin);
  await page.goto('/broadcasts');
  const set = page.getByRole('button', { name: 'Set a daily campaign limit' });
  await set.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/All campaigns of the number count together; flows, inbox chats and single API messages do not/)).toBeVisible();
  await pickOption(page, dialog.getByRole('combobox'), NUMBER);
  const amount = dialog.getByLabel('Campaign messages per day');
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await amount.fill('1.5');
  await expect(dialog.getByRole('alert')).toHaveText('Enter a whole number from 1 to 1,000,000.');
  await expect(save).toBeDisabled();
  await amount.fill('300');
  await expect(dialog.getByText(/above Meta's: 250 people/)).toBeVisible();
  await look(page, info, 'limit-dialog', save);
  await amount.focus();
  await page.keyboard.press('Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(`${NUMBER}: 0 of 300 campaign messages today`)).toBeVisible();
  expect(await limits()).toEqual([{ per_day: 300 }]);
  await look(page, info, 'limit-row', page.getByTestId('campaign-daily-limits'));

  await page.getByRole('button', { name: `Edit: ${NUMBER}` }).click();
  await expect(amount).toHaveValue('300');
  await dialog.getByRole('button', { name: 'No limit' }).click();
  await expect(page.getByText(`${NUMBER}: 0 of`)).toHaveCount(0);
  expect(await limits()).toEqual([{ per_day: null }]);

  await setLimit(5);
  await page.context().clearCookies();
  await login(page, fixtures().users.agent);
  await page.goto('/broadcasts');
  await expect(page.getByText(`${NUMBER}: 0 of 5 campaign messages today`)).toBeVisible();
  await expect(page.getByRole('button', { name: `Edit: ${NUMBER}` })).toHaveCount(0);
  await expect(set).toHaveCount(0);
});

test('the wizard says how many days the campaign takes, and refuses more than 30', async ({ page }, info) => {
  await setLimit(1);
  await login(page, fixtures().users.agent);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  const toSend = async () => {
    await page.goto('/broadcasts/new');
    await page.getByRole('button', { name: new RegExp(TEMPLATE) }).click();
    await next.click();
    await page.getByRole('button', { name: /A list picked by hand/ }).click();
    await pickOption(page, page.locator('#audience-list'), new RegExp(nameOf('list')));
    await next.click();
    await next.click();
    await page.getByPlaceholder('e.g., Summer Promo').fill(nameOf('wizard'));
    await pickOption(page, page.locator('#broadcast-send-from'), NUMBER);
  };
  const send = page.getByRole('button', { name: 'Send campaign' });
  await toSend();
  await expect(page.getByText('3 people, about 3 days')).toBeVisible();
  await expect(page.getByText(/Meta counts its own limit over any 24 hours/)).toBeVisible();
  await expect(send).toBeEnabled();
  await look(page, info, 'wizard-days', page.getByTestId('campaign-daily-limit'));
  await send.click();
  await expect(page.getByRole('dialog').getByText('3 people, about 3 days')).toBeVisible();
  await page.keyboard.press('Escape');

  // An audience of 31 needs 31 days; the count is the only thing made up here.
  await page.route('**/api/broadcasts/reach', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), count: 31 } });
  });
  await toSend();
  await expect(page.getByText(/This campaign needs about 31 days/)).toBeVisible();
  await expect(send).toBeDisabled();
  await look(page, info, 'wizard-refused', page.getByTestId('campaign-daily-limit'));
});

test('a waiting campaign says when it goes on, and Go on now needs room', async ({ page }, info) => {
  await setLimit(1);
  const { accountA, users } = fixtures();
  await db("INSERT INTO campaign_number_days(account_id,whatsapp_config_id,day,taken) VALUES($1,$2,(now() AT TIME ZONE $3)::date,1)", [accountA, numberId, ZONE]);
  const [{ id }] = await db(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,total_recipients,sent_count,whatsapp_config_id,waiting_until,waiting_reason)
    VALUES($1,$2,$3,$4,'en_US','sending',3,1,$5,(((now() AT TIME ZONE $6)::date + 1) + time '09:00') AT TIME ZONE $6,'daily_limit') RETURNING id`,
  [accountA, users.owner.id, nameOf('waits'), TEMPLATE, numberId, ZONE]);
  for (const [i, contact] of people.entries())
    await db("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at) VALUES($1,$2,$3,$4,CASE WHEN $4='sent' THEN now() END)", [accountA, id, contact, i ? 'pending' : 'sent']);
  // Its waiting job, as the worker leaves it: without one "Go on now" queues a new pass instead of refusing.
  await db(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    SELECT 'broadcast.dispatch', account_id, jsonb_build_object('broadcastId', id::text, 'scope', 'pending'), 'broadcast:' || id::text || ':initial', waiting_until
    FROM broadcasts WHERE id=$1`, [id]);

  await login(page, users.agent);
  await page.goto('/broadcasts');
  const row = page.getByRole('listitem').filter({ hasText: nameOf('waits') });
  const goesOn = /^Goes on tomorrow at 0?9:00/;
  await expect(row.getByText(goesOn)).toBeVisible();
  await look(page, info, 'list-waits', row);
  await row.getByRole('button', { name: /^More actions/ }).click();
  await expect(page.getByRole('menuitem', { name: 'Go on now' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.goto(`/broadcasts/${id}`);
  const card = page.getByTestId('campaign-waits');
  await expect(card.getByText(goesOn)).toBeVisible();
  // Neither stalled nor stopped: it goes on by itself.
  await expect(page.getByText('This campaign stopped part-way')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await look(page, info, 'campaign-waits', card);
  const goOn = card.getByRole('button', { name: 'Go on now' });
  await goOn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(/The number has no messages left today under its own daily limit/)).toBeVisible();
  const waiting = async () => (await db('SELECT waiting_until IS NOT NULL AS waits, status FROM broadcasts WHERE id=$1', [id]))[0];
  expect(await waiting()).toEqual({ waits: true, status: 'sending' });

  await setLimit(3);
  await goOn.click();
  await expect(card).toHaveCount(0);
  expect(await waiting()).toEqual({ waits: false, status: 'sending' });
});
