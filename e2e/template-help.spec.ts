import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Backlog 70 a: advice for a rejected template and "Unpause" for a paused one, at 1440 and 320 pixels, light and dark. The
// unpause request is answered here, so Meta is never asked; the route itself is unpause.integration.test.ts.

const REJECTED = 'helpspec_rejected';
const PAUSED = 'helpspec_paused';

async function db(sql: string, values: unknown[]) {
  const client = await testDatabase();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}
const cleanUp = () => db('DELETE FROM message_templates WHERE account_id=$1 AND name=ANY($2)', [fixtures().accountA, [REJECTED, PAUSED]]);

test.beforeEach(async () => {
  await cleanUp();
  const { accountA, users } = fixtures();
  const add = async (name: string, status: string, reason: string | null) => (await db(`INSERT INTO message_templates(account_id,user_id,name,body_text,category,language,status,rejection_reason,meta_template_id)
    VALUES($1,$2,$3,'Hi there','Marketing','en_US',$4,$5,$6) RETURNING id`, [accountA, users.owner.id, name, status, reason, `7${Date.now()}${name.length}`]))[0].id;
  const rejected = await add(REJECTED, 'REJECTED', 'INVALID_FORMAT');
  await add(PAUSED, 'PAUSED', null);
  await db("INSERT INTO template_status_events(account_id,template_id,status,reason,source) VALUES($1,$2,'REJECTED',$3,'webhook')",
    [accountA, rejected, 'INVALID_FORMAT\nTwo variables in a row.\n<b>Add</b> words between them.']);
});
test.afterAll(cleanUp);

for (const { width, scheme } of [{ width: 1440, scheme: 'light' }, { width: 320, scheme: 'dark' }] as const) {
  test(`explains a rejection and unpauses a template at ${width} px`, async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    // The app keeps its own light or dark choice in the browser.
    await page.addInitScript((mode) => localStorage.setItem('wacrm.mode', mode), scheme);
    let asked = 0;
    let answer: Record<string, unknown> = { result: 'unclear', status: 'PAUSED', meta_message: null };
    await page.route('**/api/whatsapp/templates/*/unpause', async (route) => {
      asked += 1;
      if (answer.result === 'active') await db("UPDATE message_templates SET status='APPROVED' WHERE account_id=$1 AND name=$2", [fixtures().accountA, PAUSED]);
      await route.fulfill({ json: answer });
    });
    await login(page, fixtures().users.admin);
    await page.goto('/templates');
    await page.getByPlaceholder(/search/i).first().fill('helpspec');

    await expect(page.locator('html')).toHaveAttribute('data-mode', scheme);
    // The row's name breaks after underscores, so it is found by the row's own words.
    const row = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(page.getByText('The template is not built the way Meta needs it.').first()).toBeVisible();
    await row(REJECTED).click();
    const advice = page.getByTestId('template-advice').filter({ visible: true });
    await expect(advice.getByText('Do not start or end the text with a variable.')).toBeVisible();
    await expect(advice.getByText('<b>Add</b> words between them.')).toBeVisible();
    const link = advice.getByRole('link', { name: 'Appeal in WhatsApp Manager' });
    await expect(link).toHaveAttribute('href', /^https:\/\/business\.facebook\.com\//);
    await link.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const box = await link.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    await testInfo.attach(`advice-${width}`, { body: await page.screenshot(), contentType: 'image/png' });
    if (width === 320) await page.keyboard.press('Escape');

    await row(PAUSED).click();
    const unpause = page.getByRole('button', { name: 'Unpause', exact: true }).filter({ visible: true });
    await unpause.first().click();
    const question = page.getByRole('alertdialog');
    await expect(question.getByText('After the third time it is switched off for good.')).toBeVisible();
    await testInfo.attach(`question-${width}`, { body: await page.screenshot(), contentType: 'image/png' });
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toBeHidden();
    expect(asked).toBe(0);

    await unpause.first().click();
    await question.getByRole('button', { name: 'Unpause' }).click();
    await expect(page.getByText('We could not tell whether Meta unpaused the template.')).toBeVisible();
    await expect(question).toBeHidden();
    await expect(unpause.first()).toBeVisible();

    answer = { result: 'active', status: 'APPROVED', meta_message: null };
    await unpause.first().click();
    await question.getByRole('button', { name: 'Unpause' }).click();
    await expect(page.getByText('Meta says the template can be sent again.')).toBeVisible();
    await expect(unpause).toHaveCount(0);
    expect(asked).toBe(2);
  });
}
