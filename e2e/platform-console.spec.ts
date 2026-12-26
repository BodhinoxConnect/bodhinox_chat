// The platform console end to end: a platform admin (an active platform_staff
// super_admin with a verified MFA factor and an MFA-confirmed session) opens every
// console page. Workspaces in different subscription states, an open billing item,
// a support request and audit rows are seeded straight into the isolated test
// database (testDatabase refuses any other). With CONSOLE_SHOTS_DIR set, full-page
// screenshots of every page are written there (never into the repository).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

const SHOTS = process.env.CONSOLE_SHOTS_DIR;
const day = 24 * 60 * 60 * 1000;

let admin: Workspace;
const workspaces: Workspace[] = [];
/** Deleted from the console by the last test. */
let doomed: Workspace;
const RECOVERY_CODE = 'E2E-DELETE-0001';
let staffId = '';
let itemId = '';
let createdDemo = false;
/** ca1-d: the only number of a call in this file. It must never reach the console. */
const VOICE_CALLER = '919800012345';

/**
 * After signing in with the password: the admin gets a verified factor (only its existence counts
 * for the console; it is never used to sign in) and the session counts as MFA-confirmed just now.
 * Added after the login, which would otherwise ask for an authenticator code.
 */
async function confirmMfa() {
  await withDb(async (db) => {
    await db.query("INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at) VALUES($1,'e2e-unused',NOW()) ON CONFLICT (user_id) DO NOTHING", [admin.owner.id]);
    await db.query('UPDATE auth_sessions SET mfa_verified_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [admin.owner.id]);
  });
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  admin = await seedWorkspace('console-admin');
  for (const label of ['paid', 'trial', 'pastdue', 'held']) workspaces.push(await seedWorkspace(`console-${label}`));
  doomed = await seedWorkspace('console-delete');
  const [paid, trial, pastDue, held] = workspaces;
  await withDb(async (db) => {
    const staff = await db.query<{ id: string }>(
      "INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,'super_admin','e2e-owner@example.invalid') RETURNING id", [admin.owner.email]);
    staffId = staff.rows[0].id;
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id,status,current_period_end) VALUES($1,'pro','active',$2)",
      [paid.accountId, new Date(Date.now() + 30 * day)]);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id,status,trial_ends_at) VALUES($1,'basic','trialing',$2)",
      [trial.accountId, new Date(Date.now() + 10 * day)]);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id,status,current_period_end) VALUES($1,'pro','past_due',$2)",
      [pastDue.accountId, new Date(Date.now() - 2 * day)]);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'free','active')", [held.accountId]);
    await db.query(`INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email)
      VALUES($1,'admin_suspended',NOW(),'e2e: unpaid invoices after reminders',$2)`, [held.accountId, admin.owner.email]);
    const item = await db.query<{ id: string }>(`INSERT INTO billing_reconciliation_items(account_id,kind,source_ref,detail)
      VALUES($1,'state_mismatch',$2,'{"stored":"active","provider":"halted","subscription_id":"sub_e2e"}') RETURNING id`,
    [pastDue.accountId, `e2e-${pastDue.accountId}`]);
    itemId = item.rows[0].id;
    await db.query(`INSERT INTO support_grants(account_id,requested_by_email,reason,requested_minutes)
      VALUES($1,$2,'e2e: customer reports failed campaign sends',60)`, [paid.accountId, admin.owner.email]);
    await db.query(`INSERT INTO platform_audit_log(admin_email,action,target_account_id,reason,detail) VALUES
      ($1,'subscription.admin_changed',$2,'e2e: annual plan paid by bank transfer','{"plan":"pro","status":"active"}'),
      ($1,'lifecycle.admin_suspended',$3,'e2e: unpaid invoices after reminders','{"block_manual":false}')`,
    [admin.owner.email, paid.accountId, held.accountId]);
  });
});

test.afterAll(async () => {
  await withDb(async (db) => {
    if (workspaces[0]) await db.query('DELETE FROM voice_calls WHERE account_id=$1', [workspaces[0].accountId]);
    if (staffId) await db.query('DELETE FROM platform_staff WHERE id=$1', [staffId]);
    if (itemId) await db.query('DELETE FROM billing_reconciliation_items WHERE id=$1', [itemId]);
    if (admin) await db.query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [admin.owner.id]);
    if (createdDemo && admin) {
      // The demo workspace this run created (owned by the admin), so the admin user can be removed.
      await db.query('DELETE FROM jobs WHERE tenant_id IN (SELECT id FROM accounts WHERE is_demo AND owner_user_id=$1)', [admin.owner.id]);
      await db.query('DELETE FROM accounts WHERE is_demo AND owner_user_id=$1', [admin.owner.id]);
    }
  });
  // The deletion order row is append-only and has no foreign key: it stays, like the audit rows.
  const all = [admin, ...workspaces, doomed].filter(Boolean);
  await removeWorkspaces(all.map((w) => w.accountId), all.map((w) => w.owner.id));
});

async function shoot(page: Page, name: string, sizes: { w: number; h: number }[], dark = false) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  // The dev server's floating indicator is not part of the page.
  await page.addStyleTag({ content: 'nextjs-portal{display:none!important}' });
  for (const { w, h } of sizes) {
    await page.setViewportSize({ width: w, height: h });
    await page.evaluate((mode) => { document.documentElement.dataset.mode = mode; }, dark ? 'dark' : 'light');
    await page.waitForTimeout(250);
    // The content scrolls inside <main>, so lay it out at full height for a full-page picture.
    const tall = await page.evaluate(() => document.querySelector('main')?.scrollHeight ?? 0);
    if (tall > h) await page.setViewportSize({ width: w, height: Math.min(tall + 120, 6000) });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${w}${dark ? '-dark' : ''}.png`), fullPage: true, animations: 'disabled' });
    await page.setViewportSize({ width: w, height: h });
  }
  await page.evaluate(() => { document.documentElement.dataset.mode = 'light'; });
  await page.setViewportSize({ width: 1440, height: 900 });
}

const WIDE = [{ w: 1440, h: 900 }, { w: 1024, h: 768 }];
const PHONE = [{ w: 390, h: 844 }];

test('a platform admin uses every console page', async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, admin.owner);
  await confirmMfa();
  const [paid, , , held] = workspaces;

  const visit = async (url: string, heading: string | RegExp) => {
    await page.goto(url);
    await settled(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
    await expect(page.locator('h1')).toHaveCount(1);
  };
  const nav = page.getByRole('navigation', { name: 'Platform sections' });

  await visit('/platform', 'Overview');
  await expect(nav.getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('overview-total')).toBeVisible();
  await expect(page.getByTestId('overview-plans')).toContainText('Growth');
  await shoot(page, 'overview', [...WIDE, ...PHONE]);
  await shoot(page, 'overview', [WIDE[0], ...PHONE], true);

  await visit('/platform/tenants?view=workspaces', 'Subscribers');
  await expect(nav.getByRole('link', { name: 'Subscribers' })).toHaveAttribute('aria-current', 'page');
  const paidRow = page.getByTestId('platform-tenant-row').filter({ hasText: paid.name });
  await expect(paidRow).toContainText('Paid');
  await expect(page.getByTestId('platform-tenant-row').filter({ hasText: held.name })).toContainText('Suspended by support');
  // On the Free plan reads "Free"; no subscription row at all (legacy Enterprise) reads "No subscription".
  await expect(page.getByTestId('platform-tenant-row').filter({ hasText: held.name })).toContainText('Free');
  await expect(page.getByTestId('platform-tenant-row').filter({ hasText: admin.name })).toContainText('No subscription');
  await expect(paidRow).toContainText('until');
  await shoot(page, 'subscribers', [...WIDE, ...PHONE]);
  await shoot(page, 'subscribers', [WIDE[0], ...PHONE], true);

  // The whole row opens the workspace.
  await paidRow.locator('td').nth(3).click();
  await expect(page).toHaveURL(new RegExp(`/platform/tenants/${paid.accountId}$`));
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(paid.name);
  await expect(page.getByRole('heading', { name: 'Subscription' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change subscription' })).toBeVisible();
  await shoot(page, 'workspace', [...WIDE, ...PHONE]);
  await shoot(page, 'workspace', [WIDE[0], ...PHONE], true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Change subscription' }).click();
  await expect(page.getByRole('dialog')).toContainText('Plan and status');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'workspace-dialog-1440.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');

  await visit('/platform/plans', 'Plans and prices');
  await expect(page.getByTestId('platform-plan-pro')).toBeVisible();
  await shoot(page, 'plans', WIDE);

  await visit('/platform/billing', 'Billing reconciliation');
  await expect(page.getByTestId('platform-reconciliation')).toContainText('Provider state differs');
  await shoot(page, 'billing', WIDE);

  await visit('/platform/health', 'Integration health');
  await expect(page.getByRole('heading', { name: 'Background work' })).toBeVisible();
  await shoot(page, 'health', WIDE);

  // ca1-d: opened from the menu, so a missing menu item fails here.
  await withDb((db) => db.query(`INSERT INTO voice_calls(account_id,channel,direction,status,remote_phone,livekit_call_id,max_call_seconds,ended_at,end_reason)
    VALUES($1,'pstn','inbound','missed',$2,$3,300,NOW(),'platform_busy')`, [paid.accountId, VOICE_CALLER, `e2e-${paid.accountId}`]));
  const voiceReply = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/platform/voice');
  await nav.getByRole('link', { name: 'Voice health' }).click();
  await expect(page).toHaveURL(/\/platform\/voice$/);
  const reply = await voiceReply;
  expect(reply.status()).toBe(200);
  expect(await reply.text()).not.toContain(VOICE_CALLER.slice(2));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Voice health');
  await expect(page.getByTestId('voice-problems-table')).toContainText(paid.name);
  await expect(page.locator('body')).not.toContainText(VOICE_CALLER.slice(2));
  await shoot(page, 'voice', WIDE);

  // Support may open it too. Billing opens the page for the price and the usage (ca3-a), and never reads the calls.
  const role = (name: string) => withDb((db) => db.query('UPDATE platform_staff SET role=$2 WHERE id=$1', [staffId, name]));
  try {
    await role('support');
    expect((await page.request.get('/api/platform/voice')).status()).toBe(200);
    await role('billing');
    expect((await page.request.get('/api/platform/voice')).status()).toBe(403);
    await page.goto('/platform');
    await settled(page);
    await expect(nav.getByRole('link', { name: 'Overview' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Voice health' })).toBeVisible();
  } finally { await role('super_admin'); }

  await visit('/platform/support', 'Support access');
  await expect(page.getByRole('table')).toContainText(paid.name);
  await shoot(page, 'support', WIDE);

  await visit('/platform/audit', 'Platform audit');
  await expect(page.getByTestId('platform-audit')).toContainText('Subscription changed');
  await page.getByRole('button', { name: 'Show detail' }).first().click();
  await expect(page.getByTestId('platform-audit')).toContainText('e2e: ');
  await shoot(page, 'audit', WIDE);

  await visit('/platform/team', 'Team');
  await expect(page.getByTestId('platform-team')).toContainText(admin.owner.email);
  await shoot(page, 'team', WIDE);

  await visit('/platform/demo', 'Demo workspace');
  const create = page.getByRole('button', { name: 'Create demo workspace' });
  await expect(create.or(page.getByTestId('platform-demo'))).toBeVisible();
  if (await create.isVisible()) {
    await shoot(page, 'demo-empty', [WIDE[0]]);
    // The test database has no demo workspace yet: create one (its seed job stays queued; no worker runs here).
    // Creating needs a reason of 10+ characters for the audit log.
    await expect(create).toBeDisabled();
    await page.getByLabel('Reason (kept in the audit log)').fill('e2e: demo for the sales team');
    await create.click();
    createdDemo = true;
  }
  await expect(page.getByTestId('platform-demo')).toBeVisible();
  await shoot(page, 'demo', WIDE);
  // The Subscribers list tags the demo workspace.
  await visit('/platform/tenants?view=workspaces', 'Subscribers');
  await expect(page.getByTestId('platform-tenant-row').filter({ hasText: 'Demo' }).first()).toBeVisible();

  // Below 1024px the same navigation opens from the menu button.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/platform/tenants');
  await settled(page);
  await page.getByRole('button', { name: 'Open menu' }).click();
  const sheetNav = page.getByRole('dialog').getByRole('navigation', { name: 'Platform sections' });
  await expect(sheetNav.getByRole('link', { name: 'Subscribers' })).toHaveAttribute('aria-current', 'page');
  if (SHOTS) {
    await page.addStyleTag({ content: 'nextjs-portal{display:none!important}' });
    await page.screenshot({ path: path.join(SHOTS, 'menu-390.png'), animations: 'disabled' });
  }
  await sheetNav.getByRole('link', { name: 'Team' }).click();
  await expect(page).toHaveURL(/\/platform\/team$/);
});

test('a super admin deletes a workspace behind the warning dialog', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  // The previous test left the admin a factor, which would make the password login ask for a code.
  await withDb((db) => db.query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [admin.owner.id]));
  await login(page, admin.owner);
  await confirmMfa();
  // A recovery code stands in for the authenticator (the replay-protected check accepts either).
  await withDb((db) => db.query('UPDATE auth_mfa_factors SET recovery_hashes=$2 WHERE user_id=$1',
    [admin.owner.id, [createHash('sha256').update(RECOVERY_CODE).digest('hex')]]));

  // The admin's own current workspace cannot be deleted.
  await page.goto(`/platform/tenants/${admin.accountId}?tab=controls`);
  await settled(page);
  const ownZone = page.getByTestId('danger-zone');
  await expect(ownZone).toContainText('You are signed in to this workspace');
  await expect(ownZone.getByRole('button', { name: 'Delete workspace' })).toBeDisabled();

  await page.goto(`/platform/tenants/${doomed.accountId}?tab=controls`);
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(doomed.name);
  const zone = page.getByTestId('danger-zone');
  await zone.scrollIntoViewIfNeeded();
  await expect(zone.getByRole('heading', { name: 'Danger zone' })).toBeVisible();
  await zone.getByRole('button', { name: 'Delete workspace' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: `Delete ${doomed.name}?` })).toBeVisible();
  await expect(dialog).toContainText('It cannot be undone');
  await expect(dialog).toContainText('tax invoices and the audit record of this deletion are kept');
  await expect(dialog).toContainText('stay registered with Meta');
  await expect(dialog.getByTestId('delete-counts')).toContainText('Members');
  const confirm = dialog.getByRole('button', { name: 'Delete permanently' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Reason (at least 10 characters)').fill('e2e: customer asked us to erase the workspace');
  await dialog.getByLabel(/Type the workspace name to confirm/).fill(doomed.name.toLowerCase());
  await dialog.getByLabel('Authenticator or recovery code').fill(RECOVERY_CODE);
  // A name that is not exactly the workspace's keeps the button disabled.
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(/Type the workspace name to confirm/).fill(doomed.name);
  await expect(confirm).toBeEnabled();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'workspace-delete-dialog-1440.png'), animations: 'disabled' });
  await confirm.click();

  await expect(page).toHaveURL(/\/platform\/tenants\?deleted=1$/);
  await settled(page);
  await expect(page.getByRole('status').filter({ hasText: 'The workspace is being deleted' })).toBeVisible();
  // No worker runs here: until it does, the workspace reads "Deleting" and offers no second delete.
  await page.goto(`/platform/tenants?view=workspaces&search=${encodeURIComponent(doomed.name)}`);
  await settled(page);
  await expect(page.getByTestId('platform-tenant-row').filter({ hasText: doomed.name })).toContainText('Deleting');
  await page.goto(`/platform/tenants/${doomed.accountId}?tab=controls`);
  await settled(page);
  await expect(page.getByTestId('danger-zone')).toContainText('Deletion ordered by');
  await expect(page.getByTestId('danger-zone').getByRole('button', { name: 'Delete workspace' })).toHaveCount(0);
  await withDb(async (db) => {
    const job = await db.query("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type='workspace.purge'", [doomed.accountId]);
    expect(job.rowCount).toBe(1);
  });
});
