import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 315: a person's figures per number in their detail on Analytics > Team, at 320 and 1440 pixels, light and dark, by
// keyboard, and the download. The figures themselves are member-numbers.integration.test.ts.

const LONG = 'Maximiliana Featherstonehaugh-Constantinopoulos Flagship Store';
const PHONE = '+91 97200 31500';
const numbers = [randomUUID(), randomUUID()];
/** Twenty numbers of a second person, the first with the most messages. */
const many = Array.from({ length: 20 }, () => randomUUID());

async function db(run: (q: (sql: string, values?: unknown[]) => Promise<unknown>) => Promise<unknown>) {
  const client = await testDatabase();
  try {
    await run((sql, values) => client.query(sql, values));
  } finally {
    await client.end();
  }
}
const cleanUp = () => db(async (q) => {
  const { accountA } = fixtures();
  await q("DELETE FROM conversations WHERE account_id=$1 AND contact_id IN (SELECT id FROM contacts WHERE account_id=$1 AND name='Numbers spec')", [accountA]);
  await q("DELETE FROM contacts WHERE account_id=$1 AND name='Numbers spec'", [accountA]);
  await q('DELETE FROM whatsapp_config WHERE id=ANY($1)', [[...numbers, ...many]]);
});

test.beforeAll(async () => {
  await cleanUp();
  await db(async (q) => {
    const { accountA, users } = fixtures();
    // Without the triggers that would date the messages and open the chats again.
    await q('BEGIN');
    await q('SET LOCAL session_replication_role = replica');
    for (const [i, id] of [...numbers, ...many].entries())
      await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,display_name) VALUES($1,$2,$3,$4,$5,'x','connected',$6)",
        [id, accountA, users.owner.id, `spec-${id}`, `spec-waba-${id}`, i > 1 ? `Branch ${String(i - 1).padStart(2, '0')}` : i ? PHONE : LONG]);
    for (const [i, number] of [numbers[0], numbers[0], numbers[1], null, ...many].entries()) {
      const person = i > 3 ? users.viewer.id : users.agent.id;
      const contact = randomUUID(), chat = randomUUID(), at = Date.now() - (i + 2) * 3_600_000;
      await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Numbers spec',$4)", [contact, accountA, users.owner.id, `919720315${String(i).padStart(3, '0')}`]);
      await q(`INSERT INTO conversations(id,account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,assigned_agent_id,created_at,resolved_at,lifecycle_state,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'resolved','closed')`, [chat, accountA, users.owner.id, contact, number ? 'whatsapp' : 'instagram', number, number ? null : randomUUID(), person,
        new Date(at), new Date(at + 1_800_000)]);
      for (const [sender, minute] of [['customer', 0], ['agent', 5 + (i % 20)]] as const)
        await q(`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at) VALUES($1,$2,$3,$4,'text','Numbers spec','delivered',$5,$6)`,
          [accountA, chat, sender, sender === 'agent' ? person : null, `wamid.${randomUUID()}`, new Date(at + minute * 60_000)]);
    }
    await q('COMMIT');
  });
});
test.afterAll(cleanUp);

const table = (page: Page) => page.locator('[data-member-numbers]');
async function open(page: Page, name = 'E2E agent', shown = LONG) {
  await page.goto('/analytics/team');
  const person = page.getByRole('button', { name: `Open the detail for ${name}` }).last();
  await person.focus();
  await page.keyboard.press('Enter');
  await expect(table(page).getByText(shown)).toBeVisible();
}
/** Texts of the dialog that are cut off, and boxes that scroll sideways. */
const cutOff = (page: Page) => page.getByRole('dialog').evaluate((root) => [root, ...root.querySelectorAll('*')].filter((e) => getComputedStyle(e).overflowX !== 'visible' && e.clientWidth > 1 && e.scrollWidth > e.clientWidth + 1)
  .map((e) => e.outerHTML.slice(0, 160)));

test('the split by number fits at both widths, light and dark', async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await login(page, fixtures().users.admin);
  for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [320, 'light'], [320, 'dark']] as const) {
    await page.setViewportSize({ width, height: 1800 });
    await page.evaluate((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    await open(page);
    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
    await expect(table(page).getByRole('row').filter({ hasText: LONG })).toContainText('2');
    await expect(table(page).getByText('Other channels', { exact: true })).toBeVisible();
    await expect(table(page).getByText(/cannot be added up/)).toBeVisible();
    expect(await cutOff(page)).toEqual([]);
    await page.getByRole('dialog').screenshot({ path: testInfo.outputPath(`numbers-${width}-${scheme}.png`), animations: 'disabled' });
  }
});

test('the keyboard sorts the table and downloads it without phone numbers', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await login(page, fixtures().users.admin);
  await page.setViewportSize({ width: 1440, height: 700 });
  await open(page);
  const download = table(page).getByRole('button', { name: 'Export CSV: By number' });
  await download.focus();
  const [file] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
  const text = fs.readFileSync(await file.path(), 'utf8');
  expect(file.suggestedFilename()).toMatch(/^team-numbers-e2e-agent-/);
  expect(text.replace('\uFEFF', '')).toMatch(/^Member,Number,Handled,Messages sent,Resolved,Median first reply \(seconds\)/);
  expect(text).toContain(LONG);
  expect(text).not.toContain('31500');
  await page.keyboard.press('Tab');
  await expect(table(page).getByRole('button', { name: 'Number', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(table(page).getByRole('columnheader', { name: 'Number' })).toHaveAttribute('aria-sort', 'ascending');
  await page.screenshot({ path: testInfo.outputPath('numbers-short-window.png'), animations: 'disabled' });
});

test('twenty numbers on a phone: five lines first, all of them by keyboard', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await login(page, fixtures().users.admin);
  await page.setViewportSize({ width: 320, height: 700 });
  // Every line has one chat; equal lines keep the server's order, so any branch can be first.
  await open(page, 'E2E viewer', 'of all 20 lines add up');
  const lines = table(page).getByRole('cell', { name: /^Branch \d\d$/ });
  await expect(lines).toHaveCount(5);
  const folded = (await table(page).boundingBox())!.height;
  expect(folded).toBeLessThan(1_100);
  expect(await cutOff(page)).toEqual([]);
  const toggle = table(page).getByRole('button', { name: 'Show all 20' });
  await toggle.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('numbers-20-folded.png'), animations: 'disabled' });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(lines).toHaveCount(20);
  expect(await cutOff(page)).toEqual([]);
  const fewer = table(page).getByRole('button', { name: 'Show fewer' });
  await expect(fewer).toBeFocused();
  // The list opens in place: the first new line is in sight, the button has moved down behind the last one.
  await expect(lines.nth(5)).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('numbers-20-all.png'), animations: 'disabled' });
  await page.keyboard.press('Enter');
  await expect(lines).toHaveCount(5);
  await expect(toggle).toBeFocused();
  await page.getByRole('link', { name: 'Open their chats' }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('link', { name: 'Open their chats' })).toBeInViewport();
});
