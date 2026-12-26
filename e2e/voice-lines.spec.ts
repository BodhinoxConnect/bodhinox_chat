import { randomBytes, randomUUID } from 'node:crypto';
import { argon2id, hash } from 'argon2';
import { expect, test, type Page } from '@playwright/test';
import { login, settled, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp, mirrored, pickOption } from './ui';

// ca3-b a workspace asks for a phone number, follows that, chooses what callers hear, and gives a number back (VOICE_LINES_ENABLED comes from
// scripts/e2e-server.cjs). What staff and the worker do is written to the database here; no phone company is contacted. The rent is invented.

const run = randomBytes(4).toString('hex');
const STAFF = `e2e-lines-${run}@example.invalid`, REASON = 'Written by a browser test';
const PHONE = '919876543210';
/** 14 and not 91: no real number. Unique over all runs. */
const number = `1422${String(Date.now()).slice(-7)}`, oldNumber = `1423${String(Date.now()).slice(-7)}`;
let asker: Workspace, live: Workspace;
let admin: SeededUser;
let lineId = '';

const sql = (text: string, values: unknown[]) => withDb((db) => db.query(text, values));
const setLine = (set: string) => sql(`UPDATE voice_lines SET ${set} WHERE id = $1`, [lineId]);

test.beforeAll(async () => {
  asker = await seedWorkspace('voice-lines-ask');
  live = await seedWorkspace('voice-lines-live');
  admin = { id: randomUUID(), email: `e2e-${run}-lines-admin@example.invalid`, password: `Aa1!${randomBytes(12).toString('base64url')}` };
  const passwordHash = await hash(admin.password, { type: argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
  await withDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE bodhinox_auth');
    await db.query('INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,$3,$4,NOW())', [admin.id, admin.email, 'E2E lines admin', passwordHash]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin')", [live.accountId, admin.id]);
    await db.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1,$2,$3,$4,'admin')", [admin.id, 'E2E lines admin', admin.email, live.accountId]);
    await db.query('COMMIT');
    // Rent is only asked where calls have a price too: money could not be added otherwise.
    await db.query('SELECT crm_platform_voice_price_set(600, NULL, $1, $2)', [STAFF, REASON]);
    await db.query('SELECT crm_platform_voice_number_price_set(5000, NULL, $1, $2)', [STAFF, REASON]);
    await db.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      SELECT unnest($1::uuid[]), '{"voice_agent":true}'::jsonb, '{"voice_lines":2}'::jsonb, 'e2e voice lines', 'e2e@example.invalid'`, [[asker.accountId, live.accountId]]);
    lineId = (await db.query<{ id: string }>(`INSERT INTO voice_lines(account_id, label, phone_number, status, sip_trunk_id, fallback, forward_number, rent_paid_to)
      VALUES($1, 'Front desk', $2, 'active', $4, 'forward', $3, (now() AT TIME ZONE 'Asia/Kolkata')::date + 20) RETURNING id`, [live.accountId, number, PHONE, `ST_e2e${run}`])).rows[0].id;
    await db.query(`INSERT INTO voice_lines(account_id, label, phone_number, status, sip_trunk_id, release_requested_at, deleted_at, provider_released_at)
      VALUES($1, 'Old shop', $2, 'paused', $3, now(), now(), now())`, [live.accountId, oldNumber, `ST_e2eold${run}`]);
  });
});
test.afterAll(async () => {
  await sql('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
  if (asker && live) await removeWorkspaces([asker.accountId, live.accountId], [asker.owner.id, live.owner.id, ...(admin ? [admin.id] : [])]);
});

const lines = (page: Page) => page.getByTestId('voice-lines');
async function openLines(page: Page) {
  await page.goto('/settings?tab=voice');
  await expect(lines(page).locator('[data-line-request]')).toBeVisible({ timeout: 60_000 });
}

/** No button of the lines that can be pressed lies under the bar for unsaved changes once it is scrolled to: a trial click fails when something covers it. */
async function uncovered(page: Page) {
  const buttons = await lines(page).locator('button:enabled').all();
  expect(buttons.length).toBeGreaterThan(2);
  for (const button of buttons) await button.click({ trial: true, timeout: 10_000 });
}

test('a request for a number is sent once, followed in words, and taken back', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, asker.owner);
  await openLines(page);
  const box = lines(page).locator('[data-line-request]');
  await box.getByRole('button', { name: 'Get a phone number' }).click();
  const name = page.getByLabel('Name for this number');
  await expect(name).toBeFocused();
  await expect(box.locator('[data-line-price]')).toHaveText('A number costs ₹50.00 a month from your calling balance (without GST). The first month is taken when the number goes live, so add money before that.');
  const send = box.getByRole('button', { name: 'Send request' });
  await name.fill('Front desk');
  await page.getByLabel('Business name as on the document').fill('Asha Clinic LLP');
  await pickOption(page, page.getByRole('combobox', { name: 'Area', exact: true }), 'Bengaluru (080)');
  await send.click();
  await expect(box.getByRole('alert')).toHaveText('Answer this question to go on.');
  await expect(box.getByRole('radio', { name: 'No', exact: true })).toBeFocused();
  // A business we cannot connect reads that, and has nothing to send.
  await box.getByRole('radio', { name: 'Yes' }).click();
  await expect(box.locator('[data-line-sector="refused"]')).toBeVisible();
  await expect(send).toHaveCount(0);
  await box.getByRole('radio', { name: 'No', exact: true }).click();
  await send.click();
  await expect(box.getByRole('alert')).toHaveText('Read this and tick the box to go on.');
  const tick = box.getByRole('checkbox');
  await expect(tick).toBeFocused();
  await page.keyboard.press('Space');
  await expect(tick).toBeChecked();

  // A refusal keeps what was typed.
  let posts = 0;
  await page.route('**/api/voice/lines/requests', (route) => (++posts === 1 ? route.fulfill({ status: 402, json: { error: 'plan_required', code: 'plan_required' } }) : route.continue()));
  await send.click();
  await expect(box.locator('form [data-line-error="plan_required"]').getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings?tab=plan');
  await expect(name).toHaveValue('Front desk');
  // Two clicks before the page can grey the button.
  await send.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(box).toHaveAttribute('data-line-request', 'requested', { timeout: 40_000 });
  await expect(box).toContainText('We have your request. Our team will contact you for the document.');
  await expect(box).toBeFocused();
  expect(posts).toBe(2);
  const { rows: [request] } = await sql('SELECT id, label, legal_name, document_type, area, status, not_regulated_at IS NOT NULL AS answered FROM voice_line_requests WHERE account_id = $1', [asker.accountId]);
  expect(request).toMatchObject({ label: 'Front desk', legal_name: 'Asha Clinic LLP', document_type: 'gst', area: '080', status: 'submitted', answered: true });

  // A request from before the question about the field of the business.
  await expect(box.locator('[data-line-sector]')).toHaveCount(0);
  await sql('UPDATE voice_line_requests SET not_regulated_at = NULL WHERE id = $1', [request.id]);

  // Our team starts, and the name does not fit.
  await sql('SELECT crm_platform_voice_line_request_set($1, $2, NULL, $3, $4)', [request.id, 'checking', STAFF, REASON]);
  await sql('SELECT crm_platform_voice_line_request_set($1, $2, $3, $4, $5)', [request.id, 'needs_customer', 'name_mismatch', STAFF, REASON]);
  await openLines(page);
  await expect(box).toHaveAttribute('data-line-request', 'needs_customer');
  await expect(box.locator('[data-line-reason="name_mismatch"]')).toHaveText('The business name you gave is not the same as on the document. Both must be the same.');
  await expect(box.locator('[data-line-sector="missing"]')).toContainText('Take back the request and ask again.');
  await box.getByRole('button', { name: 'Take back the request' }).click();
  await confirmInApp(page, 'Take back the request');
  await expect(box).toHaveAttribute('data-line-request', 'none', { timeout: 40_000 });
  await expect(box.getByRole('button', { name: 'Get a phone number' })).toBeVisible();
  expect((await sql('SELECT status FROM voice_line_requests WHERE id = $1', [request.id])).rows).toEqual([{ status: 'cancelled' }]);
});

test('the staff phone is called tested only after our test, and a changed one is untested again', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, live.owner);
  await openLines(page);
  const line = lines(page).locator(`[data-voice-line="${lineId}"]`), phone = page.getByLabel('Staff phone', { exact: true }), bar = page.getByRole('region', { name: 'Unsaved changes' });
  const save = line.getByRole('button', { name: 'Save line' }), choice = page.getByRole('combobox', { name: 'When no AI agent can answer' });
  await expect(line).toContainText('Live');
  await expect(phone).toHaveValue(`+${PHONE}`);
  await expect(line.locator('[data-line-tested]')).toHaveText('10 digits, beginning with 6 to 9. Not tested yet: callers hear the message. Our team tests a new number first.');
  await expect(line.locator('[data-line-rent="next"]')).toContainText('₹50.00 a month from your calling balance (without GST)');
  await setLine(`forward_allowed_number = '${PHONE}'`);
  await openLines(page);
  await expect(line.locator('[data-line-tested="true"]')).toContainText('Tested');

  await phone.fill('12345');
  await expect(bar).toBeVisible();
  await uncovered(page);
  await expect(line.locator('[data-line-tested="false"]')).toBeVisible();
  await save.click();
  await expect(line.locator('[data-line-error="invalid_forward_number"]')).toHaveText('This number cannot be used. Enter another staff phone.', { timeout: 40_000 });
  await expect(phone).toBeFocused();
  await expect(phone).toHaveValue('12345');
  await phone.fill('98765 43211');
  await save.click();
  await expect(phone).toHaveValue('+919876543211', { timeout: 40_000 });
  await expect(line.locator('[data-line-tested="false"]')).toBeVisible();
  await expect(bar).toHaveCount(0);
  await pickOption(page, choice, 'Play a message');
  await expect(phone).toHaveCount(0);
  await save.click();
  await expect(save).toBeDisabled({ timeout: 40_000 });
  await openLines(page);
  await expect(choice).toContainText('Play a message');
  expect((await sql('SELECT fallback, forward_number FROM voice_lines WHERE id = $1', [lineId])).rows).toEqual([{ fallback: 'message', forward_number: '919876543211' }]);
  // The phone is not used now, but it is still there until it is removed.
  await expect(line.locator('[data-line-stored-phone]')).toContainText('+919876543211');
  await line.getByRole('button', { name: 'Remove this phone' }).click();
  await expect(save).toBeFocused();
  await bar.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(line.locator('[data-line-stored-phone]')).toHaveCount(0, { timeout: 40_000 });
  await expect(bar).toHaveCount(0);
  expect((await sql('SELECT fallback, forward_number FROM voice_lines WHERE id = $1', [lineId])).rows).toEqual([{ fallback: 'message', forward_number: null }]);
});

test('an unpaid number is said with what callers hear then', async ({ page }) => {
  test.setTimeout(180_000);
  await setLine("rent_paid_to = (now() AT TIME ZONE 'Asia/Kolkata')::date - 3");
  await login(page, live.owner);
  await openLines(page);
  await expect(lines(page).locator('[data-voice-line]')).toContainText('Not paid');
  await expect(lines(page).locator('[data-line-rent="unpaid"]')).toContainText('7 days after this date, callers hear the message instead of the AI until it is paid.');
  await expect(lines(page).locator('[data-line-rent-rules]')).toContainText('The calling limits per day and month do not count it.');
  await expect(lines(page).locator('[data-former-line="given_back"]')).toContainText('Old shop');
});

test('the owner gives a number back with its last 4 digits and keeps it after all; an admin cannot', async ({ page, browser }) => {
  test.setTimeout(300_000);
  await login(page, live.owner);
  await openLines(page);
  const box = lines(page).locator('[data-line-release]'), digits = page.getByLabel('Last 4 digits of this number');
  await box.getByRole('button', { name: 'Give back this number' }).click();
  await expect(digits).toBeFocused();
  const confirm = box.getByRole('button', { name: 'Give back', exact: true });
  await digits.fill(number.slice(-4) === '0000' ? '1111' : '0000');
  await confirm.click();
  await expect(box.locator('[data-line-error="last4_mismatch"]')).toBeVisible({ timeout: 40_000 });
  await expect(digits).toBeFocused();
  await digits.fill(number.slice(-4));
  await page.keyboard.press('Enter');
  await expect(box).toHaveAttribute('data-line-release', 'asked', { timeout: 40_000 });
  await expect(box).toBeFocused();
  await expect(lines(page).locator('[data-voice-line]')).toContainText('Being given back');

  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await login(other, admin);
    await openLines(other);
    await expect(lines(other).locator('[data-line-release]')).toContainText('Only the workspace owner can keep this number.');
    await expect(lines(other).locator('[data-line-release]').getByRole('button')).toHaveCount(0);
    await box.getByRole('button', { name: 'Keep this number' }).click();
    await expect(box).toHaveAttribute('data-line-release', 'none', { timeout: 40_000 });
    await openLines(other);
    await expect(lines(other).locator('[data-line-release]')).toHaveText('Only the workspace owner can give this number back.');
  } finally { await context.close(); }
  expect((await sql('SELECT release_requested_at FROM voice_lines WHERE id = $1', [lineId])).rows).toEqual([{ release_requested_at: null }]);
});

test('the numbers mirror in Arabic on a phone, without sideways scrolling', async ({ page }) => {
  test.setTimeout(240_000);
  await setLine(`fallback = 'forward', forward_number = '${PHONE}', forward_allowed_number = NULL`);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, live.owner);
  await openLines(page);
  // Its late requests must not put the language cookie back.
  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);
  await openLines(page);
  await lines(page).locator('[data-line-request] button').click();
  await expect(page.locator('#voice-line-request-label')).toBeFocused();
  await lines(page).locator('[data-line-release] button').click();
  await expect(page.locator(`#voice-line-${lineId}-release-last4`)).toBeFocused();
  await page.locator(`#voice-line-${lineId}-label`).fill('Reception');
  await expect(page.locator('[role="region"].sticky')).toBeVisible();
  await uncovered(page);
  await mirrored(page);
  // A phone number is read from left to right, and the tick stands at the right of its text.
  await expect(page.locator(`#voice-line-${lineId}-phone`)).toHaveCSS('direction', 'ltr');
  const tick = (await lines(page).getByRole('checkbox').boundingBox())!, text = (await page.locator('label:has(#voice-line-request-ack) > span').last().boundingBox())!;
  expect(tick.x).toBeGreaterThan(text.x);
});
