import { randomInt } from 'node:crypto';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';
import { pickOption } from './ui';

// Backlog 74 on screen: "Numbers" in the wizard's last step, and "Send the remaining people from another number" on the campaign
// page, at 1440 and 320 pixels, light and dark. No worker runs here, so the paused campaign is written to the database and nothing
// is ever sent. The numbers, template, list and people are this spec's own.

const WABA = 'severalspec-waba';
const TEMPLATE = 'severalspec_template';
const nameOf = (what: string) => `Severalspec ${what} ${fixtures().runId}`;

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
  await db("DELETE FROM contact_lists WHERE account_id=$1 AND name LIKE 'Severalspec %'", [accountA]);
  await db("DELETE FROM contacts WHERE account_id=$1 AND name LIKE 'Severalspec %'", [accountA]);
  await db('DELETE FROM whatsapp_config WHERE account_id=$1 AND waba_id=$2', [accountA, WABA]);
}

let ids: Record<'North' | 'South' | 'West', string>;
let people: string[] = [];
test.beforeEach(async () => {
  test.setTimeout(240_000);
  await cleanUp();
  const { encrypt } = await import('../src/lib/whatsapp/encryption');
  const { accountA, users } = fixtures();
  const made: string[] = [];
  for (const name of ['North', 'South', 'West']) made.push((await db(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name)
    VALUES($1,$2,$3,$4,$5,'connected',$6) RETURNING id`, [accountA, users.owner.id, `9${randomInt(1e10, 9e10)}`, WABA, encrypt('e2e-only-token'), `${name} shop`]))[0].id);
  ids = { North: made[0], South: made[1], West: made[2] };
  await db(`INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status,waba_id)
    VALUES($1,$2,$3,'Our new pieces are here','Marketing','en_US','APPROVED',$4)`, [accountA, users.owner.id, TEMPLATE, WABA]);
  const [{ id: list }] = await db('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [accountA, users.owner.id, nameOf('list')]);
  people = [];
  for (let i = 0; i < 4; i++) {
    const [{ id }] = await db('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountA, users.owner.id, nameOf(`person ${i}`), `9198${randomInt(1e7, 9e7)}`]);
    people.push(id);
    await db('INSERT INTO contact_list_members(account_id,list_id,contact_id) VALUES($1,$2,$3)', [accountA, list, id]);
  }
});
test.afterAll(cleanUp);

/** Both widths in light and dark: the page and an open dialog do not scroll sideways. The pictures are for a reader. */
async function look(page: Page, info: TestInfo, name: string, shown: Locator) {
  await settled(page);
  for (const mode of ['light', 'dark']) for (const width of [320, 1440]) {
    await page.evaluate((value) => { document.documentElement.dataset.mode = value; }, mode);
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    await expect.poll(() => page.evaluate(() => Math.max(document.documentElement.scrollWidth - window.innerWidth,
      ...[...document.querySelectorAll('[role=dialog], main')].map((el) => el.scrollWidth - el.clientWidth))), { message: `${name} at ${width}` }).toBeLessThanOrEqual(0);
    // A dialog fits its screen without a scroll of its own.
    expect(await page.evaluate(() => [...document.querySelectorAll('[role=dialog]')].every((el) => el.scrollHeight <= el.clientHeight + 1))).toBe(true);
    await shown.scrollIntoViewIfNeeded();
    await expect(shown).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`${name}-${mode}-${width}.png`), animations: 'disabled' });
  }
  await page.evaluate(() => { document.documentElement.dataset.mode = 'light'; });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test('the wizard: how a campaign is split over numbers, with the keyboard, and the campaign it makes', async ({ page }, info) => {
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
  await pickOption(page, page.locator('#broadcast-send-from'), /^North shop/);
  const field = page.getByTestId('campaign-numbers');
  await expect(field).toContainText('One number');
  await pickOption(page, field.locator('#campaign-numbers-mode'), 'Split evenly over the chosen numbers');
  await expect(field.getByText(/do not raise Meta's daily limit/)).toBeVisible();
  // The main number stays; the others can be left out.
  await expect(field.getByRole('checkbox').first()).toBeDisabled();
  await field.getByRole('checkbox').nth(1).focus();
  await page.keyboard.press('Space');
  await expect(field.getByText('2 people')).toHaveCount(2);
  const send = page.getByRole('button', { name: 'Send campaign' });
  await field.getByRole('checkbox').nth(2).focus();
  await page.keyboard.press('Space');
  await expect(field.getByRole('alert')).toHaveText('Choose at least one more number.');
  await expect(send).toBeDisabled();
  await page.keyboard.press('Space');
  await look(page, info, 'numbers-split', field);
  await expect(send).toBeEnabled();
  await send.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('North shop, West shop');
  await dialog.getByRole('button', { name: 'Send campaign' }).click();
  await expect(page).toHaveURL(/\/broadcasts\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('campaign-numbers-card')).toContainText('North shop');
  expect(await db(`SELECT b.number_mode, r.whatsapp_config_id AS number, count(*)::int AS n FROM broadcasts b JOIN broadcast_recipients r ON r.broadcast_id=b.id
    WHERE b.account_id=$1 AND b.name=$2 GROUP BY 1,2`, [fixtures().accountA, nameOf('wizard')])).toEqual(expect.arrayContaining([
    { number_mode: 'split', number: ids.North, n: 2 }, { number_mode: 'split', number: ids.West, n: 2 }]));
});

test('a paused campaign: its remaining people of one number are sent from another, with a warning after Meta\'s limit', async ({ page }, info) => {
  const { accountA, users } = fixtures();
  const [{ id }] = await db(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,total_recipients,sent_count,whatsapp_config_id,number_mode,pause_reason,paused_at)
    VALUES($1,$2,$3,$4,'en_US','paused',4,1,$5,'split','spam_limit',now()) RETURNING id`, [accountA, users.owner.id, nameOf('paused'), TEMPLATE, ids.North]);
  for (const [i, contact] of people.entries()) await db(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,whatsapp_config_id)
    VALUES($1,$2,$3,$4,CASE WHEN $4='sent' THEN now() END,$5)`, [accountA, id, contact, i ? 'pending' : 'sent', i < 2 ? ids.North : ids.South]);
  // One of the two may already have it.
  const [{ id: unclear }] = await db('SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [id, people[3]]);
  await db("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [accountA, `${accountA}:broadcast:${id}:${unclear}:919800000000`]);

  await login(page, users.agent);
  await page.goto(`/broadcasts/${id}`);
  const card = page.getByTestId('campaign-numbers-card');
  await expect(card.getByRole('listitem').filter({ hasText: 'South shop' })).toContainText('2 people · 2 still waiting');
  await look(page, info, 'numbers-card', card);
  await card.getByRole('listitem').filter({ hasText: 'South shop' }).getByRole('button', { name: 'Send the remaining people from another number' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/The same message can get the next number limited too/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Move and go on' })).toBeDisabled();
  await look(page, info, 'numbers-move', dialog);
  await pickOption(page, dialog.locator('#campaign-move-to'), 'West shop');
  await dialog.getByRole('button', { name: 'Move and go on' }).click();
  await expect(page.getByText('1 person moved. 1 person needs review.')).toBeVisible();
  await expect(card).toContainText('West shop');
  expect(await db('SELECT status, whatsapp_config_id AS number, outcome_uncertain_at IS NOT NULL AS unclear FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=ANY($2::uuid[]) ORDER BY status', [id, people.slice(2)]))
    .toEqual([{ status: 'failed', number: ids.South, unclear: true }, { status: 'pending', number: ids.West, unclear: false }]);
  await expect.poll(async () => (await db('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status).toBe('sending');
});
