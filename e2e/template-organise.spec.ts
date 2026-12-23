import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// v3.1-d: selecting, archiving, limiting and deleting templates in the browser. No worker runs here, so a delete stays queued
// until this spec marks its job as dead. Templates, jobs and the team are this spec's own.

const NAMES = ['tidyspec_one', 'tidyspec_two'];
const TEAM = 'Tidyspec team';

async function db(sql: string, values: unknown[]) {
  const client = await testDatabase();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}
async function cleanUp() {
  await db("DELETE FROM jobs WHERE type='whatsapp.template_delete' AND tenant_id=$1", [fixtures().accountA]);
  await db('DELETE FROM message_templates WHERE account_id=$1 AND name=ANY($2)', [fixtures().accountA, NAMES]);
  await db('DELETE FROM teams WHERE account_id=$1 AND name=$2', [fixtures().accountA, TEAM]);
}

test.beforeEach(async () => {
  await cleanUp();
  const { accountA, users } = fixtures();
  for (const name of NAMES)
    await db("INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status) VALUES($1,$2,$3,'Hi','Marketing','en_US','APPROVED')", [accountA, users.owner.id, name]);
  await db('INSERT INTO teams(account_id,name) VALUES($1,$2)', [accountA, TEAM]);
});
test.afterAll(cleanUp);

test('an admin limits, archives, brings back and deletes templates', async ({ page }) => {
  test.setTimeout(300_000);
  const [one, two] = NAMES;
  const bar = page.getByTestId('template-bulk-bar');
  const select = (name: string) => page.getByRole('checkbox', { name: `Select ${name}`, exact: true });
  await login(page, fixtures().users.admin);
  await page.goto('/templates');
  const search = page.getByPlaceholder(/search/i).first();
  await search.fill('tidyspec');

  await select(one).click();
  await expect(bar.getByText('1 selected')).toBeVisible();
  // A selection the search hides is dropped.
  await search.fill(two);
  await expect(bar).toBeHidden();
  await search.fill('tidyspec');
  await expect(select(one)).toBeVisible();
  await expect(bar).toBeHidden();

  await select(one).click();
  await bar.getByRole('button', { name: 'Limit to teams' }).click();
  await page.getByRole('dialog').getByText(TEAM).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save teams' }).click();
  await expect(page.getByText(`Teams: ${TEAM}`)).toBeVisible();

  await select(one).click();
  await bar.getByRole('button', { name: 'Archive' }).click();
  await expect(select(one)).toBeHidden();
  await page.getByRole('button', { name: /^Archived \(/ }).click();
  await page.getByRole('button', { name: `Unarchive ${one}`, exact: true }).click();
  await page.getByRole('button', { name: 'Back to templates' }).click();
  await expect(select(one)).toBeVisible();

  await select(two).click();
  await bar.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete 1 template' }).click();
  await expect(page.getByText('Being deleted (1)')).toBeVisible();
  await expect(select(two)).toBeHidden();

  // The worker died on the last attempt: the admin sees it and asks again.
  await db("UPDATE jobs SET status='failed' WHERE type='whatsapp.template_delete' AND tenant_id=$1", [fixtures().accountA]);
  await page.getByRole('button', { name: /^Archived \(/ }).click();
  await page.getByRole('button', { name: `Delete ${two} again`, exact: true }).click();
  await expect(page.getByTestId('stalled-deletes')).toBeHidden();
  const jobs = await db("SELECT status FROM jobs WHERE type='whatsapp.template_delete' AND tenant_id=$1 AND status='pending'", [fixtures().accountA]);
  expect(jobs).toHaveLength(1);

  // Deleting the only team of a limited template says that everyone gets it.
  await page.goto('/settings?tab=members');
  const team = page.getByRole('button', { name: `Edit ${TEAM}`, exact: true });
  // The section mounts again once the workspace is known, which drops an early click.
  await expect(async () => {
    await page.getByRole('radio', { name: /^Groups/ }).click();
    await expect(team).toBeVisible({ timeout: 5_000 });
  }).toPass();
  await team.locator('xpath=following-sibling::button').click();
  await page.getByRole('menuitem', { name: `Delete ${TEAM}`, exact: true }).click();
  await expect(page.getByText('1 message template is limited to this team only. Everyone will be able to use it.')).toBeVisible();
});
