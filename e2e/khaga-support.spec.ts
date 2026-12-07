// Khaga Support, member side (plan §7, §12.5): the Support row below Settings opens the panel; a page
// note pinned on the contacts table names no customer content and is saved as the member's private
// draft; the member asks, Khaga answers (the e2e AI stub), and "Talk to a person" asks for a topic.
// The support app's side (ticket queued, a staff reply, solved) is written straight into the isolated
// test database the way the link's definers do (PR C3), and the member sees the ticket chip, the status
// lines, the reply and the rating card. Files are refused in the browser before any upload. A
// notification's ?support=<id> link opens the panel on that conversation.
import { expect, test } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

let member: Workspace;
const run = Date.now().toString(36);
const question = `How do I import contacts from a CSV file? ${run}`;
const reply = `Open Contacts, then Import (${run}).`;

test.beforeAll(async () => {
  member = await seedWorkspace('khaga-support');
});

test.afterAll(async () => {
  if (member) await removeWorkspaces([member.accountId], [member.owner.id]);
});

test('a member pins a note, asks Khaga Support, hands off, and follows the ticket to a rating', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, member.owner);
  await page.goto('/contacts');
  await settled(page);

  // The Support row sits right after Settings and opens the panel.
  const launcher = page.getByTestId('khaga-launcher');
  await expect(launcher).toBeVisible();
  await launcher.click();
  const panel = page.getByTestId('khaga-panel');
  await expect(panel).toBeVisible();
  // On desktop the 3D Khaga flies out to the bottom-right corner with the panel above him; he is
  // labelled with his mood and sits on <body>, outside the panel.
  const robot = page.getByTestId('khaga-robot');
  await expect(robot).toBeVisible();
  await expect(robot).toHaveAttribute('aria-label', /^Khaga's mood: (Happy|Angry|Funny|Lovely|Shining)$/);
  await expect(panel.getByTestId('khaga-robot')).toHaveCount(0);

  // Annotate: pin a note on the contacts table body (a redacted region). Khaga flies home as the panel closes.
  await panel.getByTestId('khaga-annotate').click();
  await expect(panel).toHaveCount(0);
  await expect(robot).toHaveCount(0);
  const body = page.locator('tbody[data-support-redact]').first();
  await expect(body).toBeVisible();
  const box = (await body.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
  await page.mouse.click(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
  const card = page.getByTestId('khaga-note-card');
  await expect(card).toBeVisible();
  // The screenshot is taken and shown before saving (or the note goes without one).
  await expect(card.getByTestId('khaga-shot-preview')).not.toContainText('Taking a screenshot', { timeout: 20_000 });
  // The note says where it is: the marked area's breadcrumb, never the rows' text.
  await expect(card.getByTestId('khaga-note-crumbs')).toHaveText('Contacts › People › Contacts table');
  await card.getByRole('radio', { name: 'Bug' }).click();
  await card.getByLabel('What did you expect?').fill('My contacts in the table');
  await card.getByLabel('Note').fill(`The table is empty ${run}`);
  await card.getByRole('button', { name: 'Save note' }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(panel.getByTestId('khaga-notes').locator('li')).toHaveCount(1, { timeout: 20_000 });
  await expect(panel.getByTestId('khaga-notes').getByLabel('Saving')).toHaveCount(0, { timeout: 30_000 });

  const drafts = await withDb(async (db) => (await db.query<{
    element: { tag: string; role: string | null; label: string | null }; path: string;
    details: { location?: { area: string; crumbs: string[]; files: string[]; route: string }; report?: { kind: string; expected: string | null }; page?: { device: string } };
  }>('SELECT element, path, details FROM support_drafts WHERE account_id = $1', [member.accountId])).rows);
  expect(drafts).toHaveLength(1);
  expect(drafts[0].path).toBe('/contacts');
  expect(drafts[0].element.label).toBeNull();
  expect(drafts[0].details.location).toMatchObject({ area: 'contacts.table', route: '/contacts' });
  expect(drafts[0].details.location!.crumbs.slice(0, 4)).toEqual(['Bodhinox Connect', 'Contacts', 'People', 'Contacts table']);
  expect(drafts[0].details.location!.files[0]).toBe('src/app/(dashboard)/contacts/page.tsx');
  expect(drafts[0].details.report).toMatchObject({ kind: 'bug', expected: 'My contacts in the table' });
  expect(drafts[0].details.page?.device).toBe('desktop');

  // Ask: the saved note goes with the first message; Khaga answers.
  await panel.getByTestId('khaga-ask').click();
  const composer = panel.getByTestId('khaga-composer');
  await expect(composer.getByRole('checkbox')).toBeChecked();
  // A file outside the allowlist is refused before any upload.
  await composer.locator('input[type=file]').setInputFiles({ name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await expect(page.getByText("logo.svg: this type of file can't be attached.")).toBeVisible();
  await expect(composer.getByTestId('khaga-file-chip')).toHaveCount(0);
  await panel.getByLabel('Message').fill(question);
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(panel.getByTestId('khaga-message-member')).toContainText(question);
  await expect(panel.getByTestId('support-annotation-card')).toContainText(/<[a-z0-9-]+\/>/);
  await expect(panel.getByTestId('support-annotation-crumbs')).toHaveText('Contacts › People › Contacts table');
  await expect(panel.getByTestId('support-annotation-kind')).toHaveText('Bug');
  await expect(panel.getByTestId('khaga-message-khaga').first()).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('khaga-notes')).toHaveCount(0);

  // Talk to a person, with a topic.
  await panel.getByTestId('khaga-handoff').click();
  await panel.getByTestId('khaga-topic').getByRole('button', { name: 'Billing' }).click();
  await expect(panel.getByTestId('khaga-topic')).toHaveCount(0, { timeout: 20_000 });
  await expect(panel.getByTestId('khaga-handoff')).toHaveCount(0);
  const conversation = await withDb(async (db) => (await db.query<{ id: string; topic: string }>(
    'SELECT id, topic FROM support_conversations WHERE account_id = $1', [member.accountId])).rows[0]);
  expect(conversation.topic).toBe('billing');

  // The support app queues, assigns, replies and solves (as the link's definers would).
  await withDb(async (db) => {
    await db.query(`UPDATE support_conversations SET ticket_key = 'CS-0042', ticket_status = 'solved', assignee_name = 'Asha',
      last_author = 'system', last_message_at = now() WHERE id = $1`, [conversation.id]);
    await db.query(`INSERT INTO support_messages(account_id, conversation_id, author, body, system_event, created_at) VALUES
      ($1, $2, 'system', 'We''ve received your request. Ticket CS-0042 is in the queue.', 'ticket_queued', now() - interval '3 minutes')`,
    [member.accountId, conversation.id]);
    // The assignment line carries the staff member's first name (crm_support_link_apply).
    await db.query(`INSERT INTO support_messages(account_id, conversation_id, author, body, system_event, staff_name, created_at) VALUES
      ($1, $2, 'system', 'Stored text', 'ticket_assigned', 'Asha', now() - interval '150 seconds')`, [member.accountId, conversation.id]);
    await db.query(`INSERT INTO support_messages(account_id, conversation_id, author, body, staff_ref, staff_name, staff_email, created_at)
      VALUES ($1, $2, 'staff', $3, 'agent-1', 'Asha', 'asha@example.invalid', now() - interval '2 minutes')`, [member.accountId, conversation.id, reply]);
    await db.query(`INSERT INTO support_messages(account_id, conversation_id, author, body, system_event, created_at) VALUES
      ($1, $2, 'system', 'Your ticket was resolved.', 'ticket_solved', now() - interval '1 minute')`, [member.accountId, conversation.id]);
  });

  await expect(panel.getByTestId('khaga-ticket-chip')).toContainText(/CS-0042\s*·\s*Resolved/, { timeout: 20_000 });
  await expect(panel.getByTestId('khaga-message-system').first()).toHaveText("We've received your request. Ticket CS-0042 is in the queue.");
  await expect(panel.getByTestId('khaga-message-system').nth(1)).toHaveText('Asha from Bodhinox Support is handling your ticket.');
  await expect(panel.getByTestId('khaga-message-staff')).toContainText(reply);
  await expect(panel.getByTestId('khaga-message-staff')).toContainText('Asha · Bodhinox Support');
  await expect(panel).not.toContainText('asha@example.invalid');

  // Rate it.
  const csat = panel.getByTestId('khaga-csat');
  await csat.getByRole('radio', { name: 'Good' }).click();
  await csat.getByLabel('Comment').fill('Quick and clear');
  await csat.getByRole('button', { name: 'Send rating' }).click();
  await expect(panel.getByTestId('khaga-csat-done')).toHaveText('Thanks! You rated this Good.');
  const rated = await withDb(async (db) => (await db.query<{ csat: string }>('SELECT csat FROM support_conversations WHERE id = $1', [conversation.id])).rows[0]);
  expect(rated.csat).toBe('good');

  // A support_update notification links to ?support=<id>: the panel opens on that conversation and the
  // parameter leaves the address bar.
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await page.goto(`/dashboard?support=${conversation.id}`);
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByTestId('khaga-message-staff')).toContainText(reply);
  await expect(page).toHaveURL(/\/dashboard$/);
});
