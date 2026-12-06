// Khaga Support end to end: a member opens the messenger, asks a product question and Khaga answers
// (the e2e AI stub), then asks for a person. Platform support staff find the thread waiting in
// Platform → Support inbox, reply and resolve it; the member sees the unread dot and the team's reply.
// Seeded straight into the isolated test database (testDatabase refuses any other).
import { expect, test } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

let member: Workspace;
let staffId = '';
const run = Date.now().toString(36);
const question = `How do I connect the WhatsApp Cloud API? ${run}`;
const reply = `Open Settings, then WhatsApp (${run}).`;

test.beforeAll(async () => {
  member = await seedWorkspace('khaga-support');
  await withDb(async (db) => {
    const staff = await db.query<{ id: string }>(
      "INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,'super_admin','e2e-owner@example.invalid') RETURNING id", [member.owner.email]);
    staffId = staff.rows[0].id;
  });
});

test.afterAll(async () => {
  await withDb(async (db) => {
    // Audit rows are append-only and stay; the support threads go with the workspace.
    if (staffId) await db.query('DELETE FROM platform_staff WHERE id=$1', [staffId]);
    if (member) await db.query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [member.owner.id]);
  });
  if (member) await removeWorkspaces([member.accountId], [member.owner.id]);
});

test('a member asks Khaga, hands off to a person, and sees the team reply', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, member.owner);
  await page.goto('/contacts');
  await settled(page);

  // The member asks; Khaga answers from the help.
  await page.getByTestId('khaga-launcher').click();
  const panel = page.getByTestId('khaga-panel');
  await expect(panel).toBeVisible();
  await panel.getByTestId('khaga-ask').click();
  await panel.getByLabel('Message').fill(question);
  await panel.getByRole('button', { name: 'Send' }).click();
  await expect(panel.getByTestId('khaga-message-member')).toContainText(question);
  await expect(panel.getByTestId('khaga-message-khaga').first()).toBeVisible({ timeout: 30_000 });

  // "Talk to a person" passes it to the team.
  await panel.getByTestId('khaga-handoff').click();
  await expect(panel.getByTestId('khaga-message-khaga').last()).toContainText('Bodhinox team');
  await expect(panel.getByTestId('khaga-handoff')).toHaveCount(0);

  // Staff: MFA-verified console session, then the Support inbox.
  await withDb(async (db) => {
    await db.query("INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at) VALUES($1,'e2e-unused',NOW()) ON CONFLICT (user_id) DO NOTHING", [member.owner.id]);
    await db.query('UPDATE auth_sessions SET mfa_verified_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [member.owner.id]);
  });
  await page.goto('/platform/support-inbox');
  await settled(page);
  const inbox = page.getByTestId('platform-support-inbox');
  await inbox.getByTestId('support-inbox-row').filter({ hasText: run }).click();
  const thread = inbox.getByTestId('support-inbox-thread');
  await expect(thread).toContainText(question);
  await inbox.getByLabel('Reply').fill(reply);
  await inbox.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.getByText('Reply sent.')).toBeVisible();
  await inbox.getByRole('button', { name: 'Mark resolved' }).click();
  await expect(page.getByText('Marked resolved.')).toBeVisible();

  const actions = await withDb(async (db) => (await db.query<{ action: string; detail: string }>(
    "SELECT action, detail::text AS detail FROM platform_audit_log WHERE admin_email=$1 AND action LIKE 'support.%' ORDER BY created_at",
    [member.owner.email])).rows);
  expect(actions.map((r) => r.action)).toEqual(['support.replied', 'support.resolved']);
  for (const r of actions) expect(r.detail).not.toContain(run);

  // The member: an unread count on the sidebar Support button, and the team's reply in the thread.
  await page.goto('/contacts');
  await settled(page);
  await expect(page.getByTestId('khaga-unread')).toBeVisible();
  await page.getByTestId('khaga-launcher').click();
  await page.getByTestId('khaga-panel').getByTestId('khaga-conversation').filter({ hasText: run }).first().click();
  await expect(page.getByTestId('khaga-message-staff')).toContainText(reply);
  await expect(page.getByTestId('khaga-unread')).toHaveCount(0);
});
