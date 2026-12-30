import { randomInt } from 'node:crypto';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 70 b on screen: messages Meta holds, the filter for these people, dropped messages and the pause, at 1440 and 320 pixels,
// light and dark. No worker runs here, so the campaign is written to the database and nothing is ever sent.

const TEMPLATE = 'heldspec_template';
const nameOf = (what: string) => `Heldspec ${what} ${fixtures().runId}`;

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
  await db('DELETE FROM broadcasts WHERE account_id=$1 AND template_name=$2', [accountA, TEMPLATE]);
  await db("DELETE FROM contacts WHERE account_id=$1 AND name LIKE 'Heldspec %'", [accountA]);
}
test.beforeEach(async () => {
  test.setTimeout(300_000);
  await cleanUp();
});
test.afterAll(cleanUp);

/** Both widths in light and dark: the page and an open dialog do not scroll sideways. The pictures are for a reader. */
async function look(page: Page, info: TestInfo, name: string, shown: Locator) {
  await settled(page);
  for (const mode of ['light', 'dark']) for (const width of [320, 1440]) {
    await page.evaluate((value) => { document.documentElement.dataset.mode = value; }, mode);
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    await expect.poll(() => page.evaluate(() => Math.max(document.documentElement.scrollWidth - window.innerWidth,
      ...[...document.querySelectorAll('[role=dialog], [role=alertdialog], main')].map((el) => el.scrollWidth - el.clientWidth))), { message: `${name} at ${width}` }).toBeLessThanOrEqual(0);
    await shown.scrollIntoViewIfNeeded();
    await expect(shown).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`${name}-${mode}-${width}.png`), animations: 'disabled' });
  }
  await page.evaluate(() => { document.documentElement.dataset.mode = 'light'; });
}

test('the campaign page says how many messages Meta holds, filters these people, and warns before cancelling the rest', async ({ page }, info) => {
  const { accountA, users } = fixtures();
  const [{ id }] = await db(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,total_recipients,paused_at,pause_reason)
    VALUES($1,$2,$3,$4,'en_US','paused',5,now(),'held_dropped') RETURNING id`, [accountA, users.owner.id, nameOf('campaign'), TEMPLATE]);
  const add = async (who: string, status: string, over: { held?: boolean; code?: number } = {}) => {
    const [{ id: contact }] = await db('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountA, users.owner.id, nameOf(who), `1628${randomInt(1e6, 9e6)}`]);
    await db(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,held_at,error_code,error_message)
      VALUES($1,$2,$3,$4::text,CASE WHEN $4::text='pending' THEN NULL ELSE now() END,CASE WHEN $5::boolean THEN now() - interval '20 minutes' END,$6::int,CASE WHEN $6::int IS NOT NULL THEN 'stored' END)`,
    [accountA, id, contact, status, over.held === true, over.code ?? null]);
  };
  await add('held one', 'sent', { held: true });
  await add('held two', 'sent', { held: true });
  await add('reached', 'delivered');
  await add('dropped', 'failed', { code: -135000 });
  await add('waiting', 'pending');

  await login(page, users.agent);
  await page.goto(`/broadcasts/${id}`);
  const card = page.getByTestId('campaign-held-by-meta');
  await expect(card.getByText('Meta is holding 2 messages to check the reactions.')).toBeVisible({ timeout: 60_000 }); // first compile of the page
  await expect(card.getByText(/The first one has been held since/)).toBeVisible();
  await expect(page.getByText(/^Paused because Meta held messages of your business/)).toBeVisible();
  await expect(page.getByText(/^Dropped by Meta: reactions to your business/)).toBeVisible();
  // Final: nobody is left for "Retry failed".
  await expect(page.getByRole('button', { name: /^Retry/ })).toHaveCount(0);
  await look(page, info, 'held-card', card);

  const chip = page.getByRole('button', { name: /^Held by Meta/ });
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('cell', { name: new RegExp(nameOf('held one')) })).toBeVisible();
  await expect(page.getByRole('cell', { name: new RegExp(nameOf('held two')) })).toBeVisible();
  await expect(page.getByRole('cell', { name: new RegExp(nameOf('reached')) })).toHaveCount(0);
  await look(page, info, 'held-filter', chip);

  await page.getByRole('button', { name: /^More actions/ }).click();
  await page.getByRole('menuitem', { name: 'Cancel remaining' }).click();
  const warning = page.getByText(/Messages Meta is holding can still arrive\./);
  await expect(warning).toBeVisible();
  await look(page, info, 'held-cancel', warning);
  await page.keyboard.press('Escape');

  // Released: the card and the filter go.
  await db('UPDATE broadcast_recipients SET held_at=NULL WHERE broadcast_id=$1', [id]);
  await page.reload();
  await expect(page.getByText(/^Paused because Meta held messages of your business/)).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(chip).toHaveCount(0);
});
