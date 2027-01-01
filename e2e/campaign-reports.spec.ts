import fs from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 312: the card on a campaign's page, messages outside campaigns by tag and a line per A/B version in the download, at 320 and
// 1440 pixels, light and dark. The figures themselves are campaign-reports.integration.test.ts.

const NAME = 'Campaign reports spec', TAG = '=Spec tag for messages outside campaigns';
const SCREENS = [{ width: 1440, scheme: 'light' }, { width: 1440, scheme: 'dark' }, { width: 320, scheme: 'light' }, { width: 320, scheme: 'dark' }] as const;
let campaign = '';

async function db(run: (q: (sql: string, values?: unknown[]) => Promise<{ id: string }[]>) => Promise<void>) {
  const client = await testDatabase();
  try {
    await run(async (sql, values) => (await client.query(sql, values)).rows);
  } finally {
    await client.end();
  }
}
const cleanUp = () => db(async (q) => {
  for (const table of ['broadcasts', 'tags', 'contacts']) await q(`DELETE FROM ${table} WHERE account_id=$1 AND name=ANY($2)`, [fixtures().accountA, [NAME, TAG]]);
});

test.beforeAll(async () => {
  await cleanUp();
  await db(async (q) => {
    const { accountA, users } = fixtures();
    [{ id: campaign }] = await q("INSERT INTO broadcasts(account_id,user_id,name,template_name,status,created_at) VALUES($1,$2,$3,'spec_a','sending',now() - interval '2 days') RETURNING id", [accountA, users.owner.id, NAME]);
    const [variant] = await q("INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language,template_variables) VALUES($1,$2,0,'spec_a','en_US','{}'), ($1,$2,1,'spec_b','en_US','{}') RETURNING id", [accountA, campaign]);
    const [tag] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [accountA, users.owner.id, TAG]);
    const [contact] = await q("INSERT INTO contacts(account_id,user_id,name,phone,opted_out_at,opt_out_source) VALUES($1,$2,$3,$4,now() - interval '1 day','keyword') RETURNING id", [accountA, users.owner.id, NAME, `1629${String(Date.now()).slice(-7)}`]);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountA, contact.id, tag.id]);
    await q("UPDATE contact_consent_events SET created_at=now() - interval '1 day' WHERE contact_id=$1", [contact.id]);
    const [chat] = await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [accountA, users.owner.id, contact.id]);
    await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at,whatsapp_message_id,variant_id)
      VALUES($1,$2,$3,'read',now() - interval '2 days',now() - interval '2 days',$4,$5)`, [accountA, campaign, contact.id, `spec.${campaign}`, variant.id]);
    const [message] = await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,status,message_id,interactive_payload,created_at)
      VALUES($1,$2,'bot','text','read',$3,$4,now() - interval '2 days') RETURNING id`, [accountA, chat.id, `spec.${campaign}`, JSON.stringify({ broadcast_id: campaign })]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,status,created_at) SELECT $1,$2,'agent','text','sent',now() - interval '1 day' FROM generate_series(1,3)", [accountA, chat.id]);
    await q("INSERT INTO message_reactions(account_id,message_id,conversation_id,actor_type,actor_id,emoji) VALUES($1,$2,$3,'customer',$4,'👍')", [accountA, message.id, chat.id, contact.id]);
    await q("UPDATE broadcasts SET status='paused', pause_reason='spam_limit' WHERE id=$1", [campaign]);
    await q("UPDATE broadcasts SET status='sent', pause_reason=NULL WHERE id=$1", [campaign]);
  });
});
test.afterAll(cleanUp);

const fits = (page: Page) => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('main')].every((e) => e.scrollWidth <= e.clientWidth));

test('a viewer reads reactions, opt-outs, pauses and messages by tag at both widths, light and dark', async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await login(page, fixtures().users.viewer);
  for (const { width, scheme } of SCREENS) {
    await page.setViewportSize({ width, height: width === 320 ? 7000 : 3600 });
    await page.evaluate((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    await page.goto(`/broadcasts/${campaign}`);
    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
    const card = page.getByRole('region', { name: 'Reactions, opt-outs and pauses' });
    for (const text of ['1 person reacted', '1 person opted out after this campaign', "Paused · Meta's spam limit"]) await expect(card).toContainText(text);
    expect(await fits(page)).toBe(true);
    await card.screenshot({ path: testInfo.outputPath(`campaign-card-${width}-${scheme}.png`) });

    await page.goto('/analytics/campaigns');
    const tags = page.getByRole('region', { name: 'Messages outside campaigns by tag' });
    await tags.scrollIntoViewIfNeeded();
    await expect(tags.getByRole('row').filter({ hasText: TAG })).toContainText('3');
    expect(await tags.getByRole('table').evaluate((e) => e.parentElement!.scrollWidth <= e.parentElement!.clientWidth)).toBe(true);
    expect(await fits(page)).toBe(true);
    await tags.screenshot({ path: testInfo.outputPath(`messages-by-tag-${width}-${scheme}.png`) });
  }
});

test('the downloads hold the tags and a line per version', async ({ page }) => {
  test.setTimeout(120_000);
  // Tall, so that the block is near the window and loads.
  await page.setViewportSize({ width: 1440, height: 3600 });
  await login(page, fixtures().users.viewer);
  await page.goto('/analytics/campaigns');
  const download = async (button: Locator) => {
    // Off until the figures are there, and a key press does not wait for that.
    await expect(button).toBeEnabled();
    const waiting = page.waitForEvent('download');
    await button.press('Enter');
    return fs.readFileSync(await (await waiting).path(), 'utf8');
  };
  const tags = page.getByRole('region', { name: 'Messages outside campaigns by tag' });
  expect(await download(tags.getByRole('button', { name: 'Export CSV' }))).toContain(`'${TAG},3,1`);
  await page.getByRole('button', { name: NAME }).first().press('Enter');
  const text = await download(page.getByRole('dialog').getByRole('button', { name: 'Export CSV' }));
  expect(text).toContain('Sent,1,100.0%,Version A (spec_a)');
  expect(text).toContain('Sent,0,,Version B (spec_b)');
  // The versions cannot be loaded: the campaign's own lines, and the page says so.
  await page.route('**/api/analytics/campaigns?broadcast=*', (route) => route.fulfill({ status: 503, json: { code: 'busy' } }));
  const plain = await download(page.getByRole('dialog').getByRole('button', { name: 'Export CSV' }));
  expect(plain).toContain('Sent,1,100.0%');
  expect(plain).not.toContain('Version');
  await expect(page.getByText('The versions could not be loaded.')).toBeVisible();
});
