// v1.4-r: the owner sets a member's login phone; the member confirms it with a code on WhatsApp and signs in with the
// next one. scripts/e2e-server.cjs turns the switches on, and scripts/e2e-whatsapp-code-stub.cjs answers instead of Meta.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { login } from './fixtures';
import { eventually, removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

const PHONE = `9198${String(Date.now()).slice(-8)}`;
/** The codes sent to the number so far, oldest first. */
function codes(): string[] {
  const file = path.join(os.tmpdir(), 'bodhinox-e2e', 'whatsapp-codes.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((message) => message.to === PHONE).map((message) => message.template.components[0].parameters[0].text);
}

test.describe('sign-in codes on WhatsApp', () => {
  let workspace: Workspace, other: Workspace;

  test.beforeAll(async () => {
    workspace = await seedWorkspace('wa-code');
    other = await seedWorkspace('wa-code-member');
    await withDb(async (db) => {
      await db.query('DELETE FROM accounts WHERE id=$1', [other.accountId]);
      await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [workspace.accountId, other.owner.id]);
      await db.query(`INSERT INTO profiles(id,user_id,full_name,email,account_id,account_role) VALUES($1,$2,'E2E member',$3,$4,'agent')
        ON CONFLICT(user_id) DO UPDATE SET full_name=EXCLUDED.full_name,account_id=EXCLUDED.account_id,account_role=EXCLUDED.account_role`,
      [randomUUID(), other.owner.id, other.owner.email, workspace.accountId]);
    });
  });
  test.afterAll(async () => { await removeWorkspaces([workspace.accountId], [workspace.owner.id, other.owner.id]); });

  test('the owner lists a number, the member confirms it and signs in with a code', async ({ page, browser }) => {
    test.setTimeout(180_000);
    await login(page, workspace.owner);
    await page.goto('/settings?tab=members');
    await page.getByRole('button', { name: /E2E member/ }).last().click();
    await page.getByRole('menuitem', { name: 'Login phone' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByTestId('login-phone-status')).toHaveText('Not set');
    await dialog.getByLabel('Phone number').fill(`+${PHONE}`);
    await dialog.locator('input[type="password"]').fill(workspace.owner.password);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    expect(codes()).toHaveLength(0);

    const context = await browser.newContext();
    try {
      const member = await context.newPage();
      await login(member, other.owner);
      await member.goto('/mfa');
      await expect(member.getByText(`Codes go to your number ending in ${PHONE.slice(-2)}.`)).toBeVisible();
      await member.locator('#currentPassword').fill(other.owner.password);
      await member.getByRole('button', { name: 'Code on WhatsApp' }).click();
      await expect(member.getByText('We sent a 6-digit code to your WhatsApp.')).toBeVisible();
      await member.locator('#code').fill(codes().at(-1)!);
      await member.getByRole('button', { name: 'Verify and enable' }).click();
      await member.getByRole('button', { name: 'I saved my recovery codes' }).click();
    } finally {
      await context.close();
    }

    const again = await browser.newContext();
    try {
      const member = await again.newPage();
      await member.goto('/login');
      await member.locator('input[type="email"]').fill(other.owner.email);
      await member.locator('input[type="password"]').fill(other.owner.password);
      await member.locator('button[type="submit"]').click();
      const code = await eventually(async () => codes()[1]);
      await member.locator('input[autocomplete="one-time-code"]').fill(code);
      await member.locator('button[type="submit"]').click();
      await expect(member).not.toHaveURL(/\/login/);
    } finally {
      await again.close();
    }
  });
});
