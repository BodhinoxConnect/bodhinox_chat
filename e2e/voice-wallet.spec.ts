import { randomBytes, randomUUID } from 'node:crypto';
import { argon2id, hash } from 'argon2';
import { expect, test, type Page } from '@playwright/test';
import { login, settled, type SeededUser } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { mirrored } from './ui';

// ca3-a the calling balance (VOICE_WALLET_ENABLED comes from scripts/e2e-server.cjs): balance, adding money, limits, history, the warning and
// the delete window. Money is written as staff and the worker write it. Razorpay is never contacted: the order and the payment window are
// played here. The price of 600 paise a minute is invented.

const run = randomBytes(4).toString('hex');
const STAFF = `e2e-wallet-${run}@example.invalid`, REASON = 'Written by a browser test';
let workspace: Workspace, empty: Workspace;
let agentMember: SeededUser;

const credit = (accountId: string, paise: number) => withDb((db) =>
  db.query("SELECT crm_platform_voice_wallet_entry($1, 'credit', $2, NULL, $3, $4, $5)", [accountId, paise, randomUUID(), STAFF, REASON]));

test.beforeAll(async () => {
  workspace = await seedWorkspace('voice-wallet');
  empty = await seedWorkspace('voice-wallet-empty');
  agentMember = { id: randomUUID(), email: `e2e-${run}-wallet-agent@example.invalid`, password: `Aa1!${randomBytes(12).toString('base64url')}` };
  const passwordHash = await hash(agentMember.password, { type: argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
  await withDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE bodhinox_auth');
    await db.query('INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,$3,$4,NOW())', [agentMember.id, agentMember.email, 'E2E wallet agent', passwordHash]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [workspace.accountId, agentMember.id]);
    await db.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1,$2,$3,$4,'agent')", [agentMember.id, 'E2E wallet agent', agentMember.email, workspace.accountId]);
    await db.query('COMMIT');
    await db.query('SELECT crm_platform_voice_price_set(600, NULL, $1, $2)', [STAFF, REASON]);
    await db.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"voice_agent":true}'::jsonb, '{}'::jsonb, 'e2e voice wallet', 'e2e@example.invalid')`, [workspace.accountId]);
    await db.query('INSERT INTO voice_settings(account_id) VALUES($1)', [workspace.accountId]);
  });
  await credit(workspace.accountId, 15_000);
  await withDb((db) => db.query(`INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, call_id, seconds, paise_per_minute)
    SELECT $1, 'call', -10, 'call:' || c::text, c, 1, 600 FROM (SELECT gen_random_uuid() AS c FROM generate_series(1, 60)) g`, [workspace.accountId]));
  await withDb((db) => db.query('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) VALUES($1, $2, 2400, 600, 240)', [workspace.accountId, randomUUID()]));
});
test.afterAll(async () => {
  await withDb((db) => db.query('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]));
  if (workspace && empty) await removeWorkspaces([workspace.accountId, empty.accountId], [workspace.owner.id, empty.owner.id, agentMember.id]);
});

const card = (page: Page) => page.getByTestId('wallet-card');
async function openPlan(page: Page) {
  await page.goto('/settings?tab=plan');
  await expect(card(page).locator('[data-wallet-free]')).toBeVisible({ timeout: 60_000 });
}

test('an owner sees free and held money, the minutes, the price and the history page by page, and saves the limits', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, workspace.owner);
  await openPlan(page);
  // 15,000 - 600 used - 2,400 held = 12,000 paise free, at 600 a minute.
  await expect(card(page).locator('[data-wallet-free]')).toHaveText('₹120.00');
  await expect(card(page).locator('[data-wallet-minutes]')).toContainText('about 20 min');
  await expect(card(page).locator('[data-wallet-held]')).toContainText('₹24.00');
  await expect(card(page).locator('[data-wallet-price]')).toHaveText('Price per minute: ₹6.00 + GST');
  await expect(card(page).locator('[data-wallet-warning="low"]')).toBeVisible();
  const entries = card(page).locator('[data-wallet-entry]');
  await expect(entries).toHaveCount(50);
  await expect(entries.first()).toContainText('-₹0.10');
  await card(page).getByRole('button', { name: 'Show more' }).click();
  await expect(entries).toHaveCount(61);
  await expect(entries.last()).toContainText('Free credit');
  await expect(entries.last()).toContainText('+₹150.00');
  await expect(card(page).getByRole('button', { name: 'Show more' })).toHaveCount(0);

  const day = page.getByLabel('Limit per day'), save = page.getByRole('region', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save' });
  await day.fill('12.5');
  await save.click();
  await expect(card(page).getByRole('alert')).toHaveText('Enter whole rupees, or leave it empty.');
  await day.fill('500');
  await save.click();
  await expect(page.getByText('Limits saved')).toBeVisible({ timeout: 40_000 });
  await page.reload();
  await expect(day).toHaveValue('500', { timeout: 60_000 });
  await expect(page.getByLabel('Limit per month')).toHaveValue('');

  // A limit that is reached is said here and on the Calling agent page. ₹24.00 are held today.
  await day.fill('30');
  await save.click();
  await expect(card(page).locator('[data-wallet-warning="reached.day"]')).toContainText('midnight (India time)', { timeout: 40_000 });
  await page.goto('/calling-agent');
  await expect(page.locator('[data-wallet-warning="reached.day"]')).toBeVisible({ timeout: 60_000 });
  await openPlan(page);
  await day.fill('');
  await save.click();
  await expect(card(page).locator('[data-wallet-warning="reached.day"]')).toHaveCount(0, { timeout: 40_000 });
});

test('adding money shows GST before paying, opens the window with the order as it came, and only the arrived money counts', async ({ page }) => {
  test.setTimeout(240_000);
  // The server here has no Razorpay keys, so it offers no payment: that part of its answer is added.
  await page.route('**/api/voice/wallet', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), topup: { min_rupees: 100, max_rupees: 100_000, gst_bps: 1_800 } } });
  });
  const notes = { kind: 'e2e', topup_id: randomUUID(), account_id: workspace.accountId };
  const asked: unknown[] = [];
  let refuse = 'profile_required';
  await page.route('**/api/voice/wallet/topups', async (route) => {
    asked.push(route.request().postDataJSON());
    if (refuse) return route.fulfill({ status: 409, json: { error: refuse, code: refuse } });
    await route.fulfill({ status: 201, json: { order_id: 'order_e2e', amount: 59_000, key_id: 'rzp_test_e2e', prefill: { name: 'Clinic', email: 'clinic@example.invalid' }, notes } });
  });
  await page.route(/razorpay\.com/, (route) => route.abort());
  await page.addInitScript(() => {
    const w = window as unknown as { Razorpay: unknown; opened: unknown[]; outcome: 'paid' | 'closed' };
    w.opened = [];
    w.outcome = 'closed';
    w.Razorpay = class {
      constructor(private o: { handler: () => void; modal: { ondismiss: () => void } }) { w.opened.push(JSON.parse(JSON.stringify(o))); }
      open() { if (w.outcome === 'paid') this.o.handler(); else this.o.modal.ondismiss(); }
    };
  });
  await login(page, workspace.owner);
  await openPlan(page);
  const amount = page.locator('#wallet-amount'), sum = page.locator('[data-wallet-sum]'), paid = card(page).locator('[data-wallet-paid]');
  await amount.fill('99');
  await expect(sum).toHaveCount(0);
  await expect(card(page).getByRole('button', { name: 'Add money' })).toBeDisabled();
  await amount.fill('500');
  await expect(sum).toContainText('₹500.00');
  await expect(sum).toContainText('₹90.00');
  await expect(sum).toContainText('₹590.00');
  await amount.fill('1,000');
  await expect(sum).toContainText('₹1,180.00');
  await amount.fill('500');
  const pay = card(page).getByRole('button', { name: 'Pay ₹590.00' });
  await pay.click();
  await expect(page.locator('[data-wallet-error="profile_required"]').getByRole('link')).toHaveAttribute('href', '/settings?tab=billing-details');

  // The member closes the window: nothing is awaited, and the amount stays.
  refuse = '';
  await pay.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { opened: unknown[] }).opened.length)).toBe(1);
  await expect(pay).toBeEnabled();
  await expect(paid).toHaveCount(0);

  await page.evaluate(() => { (window as unknown as { outcome: string }).outcome = 'paid'; });
  await pay.click();
  await expect(paid).toHaveText('Payment received. We are confirming it.');
  await expect(paid).toBeFocused();
  expect(await page.evaluate(() => (window as unknown as { opened: unknown[] }).opened[1])).toMatchObject({ order_id: 'order_e2e', amount: 59_000, currency: 'INR', key: 'rzp_test_e2e', notes });
  expect(asked).toEqual([{ rupees: 500 }, { rupees: 500 }, { rupees: 500 }]);
  // Two more looks later it still waits: the window's word is not money.
  await page.waitForResponse((r) => r.url().endsWith('/api/voice/wallet'));
  await page.waitForResponse((r) => r.url().endsWith('/api/voice/wallet'));
  await expect(paid).toHaveAttribute('data-wallet-paid', 'confirming');
  await expect(card(page).locator('[data-wallet-free]')).toHaveText('₹120.00');

  // What the worker does when Razorpay's webhook has come.
  const topup = randomUUID(), id = topup.replaceAll('-', '').slice(0, 20);
  await withDb(async (db) => {
    await db.query("INSERT INTO voice_topups(id, account_id, credit_paise, charge_paise, status, provider_order_id, provider_payment_id, paid_at) VALUES($1, $2, 50000, 59000, 'paid', $3, $4, now())",
      [topup, workspace.accountId, `order_${id}`, `pay_${id}`]);
    await db.query("INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, topup_id) VALUES($1, 'topup', 50000, 'topup:' || $2::text, $2::uuid)", [workspace.accountId, topup]);
  });
  await expect(card(page).locator('[data-wallet-free]')).toHaveText('₹620.00', { timeout: 20_000 });
  await expect(paid).toHaveCount(0);
  await expect(card(page).locator('[data-wallet-entry]').first()).toContainText('+₹500.00', { timeout: 20_000 });
  await expect(card(page).locator('[data-wallet-warning]')).toHaveCount(0);
});

test('an agent sees nothing about money, on the page or from the server', async ({ page }) => {
  test.setTimeout(180_000);
  const asked: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/api/voice/wallet')) asked.push(request.url()); });
  await login(page, agentMember);
  await page.goto('/calling-agent');
  await expect(page.locator('[data-calling-link="calls"]')).toBeVisible({ timeout: 60_000 });
  await settled(page);
  await expect(page.locator('[data-wallet-warning]')).toHaveCount(0);
  await page.goto('/settings?tab=plan');
  await settled(page);
  await expect(card(page)).toHaveCount(0);
  expect(asked).toEqual([]);
  for (const path of ['', '/entries']) expect((await page.request.get(`/api/voice/wallet${path}`)).status()).toBe(403);
});

test('a workspace without money sees the empty state, and its delete window names no balance', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, empty.owner);
  await openPlan(page);
  await expect(card(page).locator('[data-wallet-free]')).toHaveText('₹0.00');
  await expect(card(page).locator('[data-wallet-warning="empty"]')).toBeVisible();
  await expect(card(page).locator('[data-wallet-no-entries]')).toHaveText('No payments or calls yet.', { timeout: 20_000 });
  await page.goto('/settings?tab=workspace');
  const asked = page.waitForResponse((r) => r.url().endsWith('/api/voice/wallet'));
  await page.getByRole('button', { name: 'Delete this workspace' }).click({ timeout: 60_000 });
  await asked;
  await expect(page.getByRole('dialog')).toContainText('Export your data first');
  await expect(page.locator('[data-delete-balance]')).toHaveCount(0);
});

test('the Calling agent page warns and leads to the balance, and the delete window names the money that is left', async ({ page }) => {
  test.setTimeout(180_000);
  // The money of the test before this one goes again.
  await withDb(async (db) => {
    const { extra } = (await db.query<{ extra: number }>('SELECT (balance_paise - 15000)::int AS extra FROM voice_wallets WHERE account_id = $1', [workspace.accountId])).rows[0];
    if (extra > 0) await db.query("SELECT crm_platform_voice_wallet_entry($1, 'correction', $2, NULL, $3, $4, $5)", [workspace.accountId, extra, randomUUID(), STAFF, REASON]);
  });
  await login(page, workspace.owner);
  await page.goto('/calling-agent');
  const warning = page.locator('[data-wallet-warning="low"]');
  await expect(warning).toBeVisible({ timeout: 60_000 });
  await warning.getByRole('link', { name: 'Open the balance' }).click();
  await expect(page).toHaveURL(/\/settings\?tab=plan$/, { timeout: 60_000 });
  await page.goto('/settings?tab=workspace');
  await page.getByRole('button', { name: 'Delete this workspace' }).click({ timeout: 60_000 });
  await expect(page.locator('[data-delete-balance]')).toContainText(/₹\d+\.00 is left in your calling balance\. Money you paid can be refunded: ask support before the workspace is deleted\./, { timeout: 20_000 });
});

test('the card mirrors in Arabic on a phone, without sideways scrolling', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/voice/wallet', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), topup: { min_rupees: 100, max_rupees: 100_000, gst_bps: 1_800 } } });
  });
  await login(page, workspace.owner);
  await openPlan(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  // Its late requests must not put the language cookie back.
  await settled(page);
  await page.route('**/api/account/locale', (route) => route.fulfill({
    json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
  }));
  await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL('/', page.url()).href, httpOnly: true, sameSite: 'Lax' }]);
  await openPlan(page);
  await page.locator('#wallet-amount').fill('100000');
  await expect(page.locator('[data-wallet-sum]')).toContainText('₹1,18,000.00');
  await expect(card(page)).toContainText('رصيد المكالمات');
  await expect(card(page).locator('[data-wallet-entry]').first()).toBeVisible({ timeout: 20_000 });
  await mirrored(page);
  const label = (await card(page).locator('[data-wallet-entry] span').first().boundingBox())!, money = (await card(page).locator('[data-wallet-entry] bdi').first().boundingBox())!;
  expect(label.x).toBeGreaterThan(money.x);
});
