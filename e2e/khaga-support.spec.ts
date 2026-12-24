// Khaga Support, member side (plan §7, §12.5): the Support row below Settings opens the panel; the
// annotate bar can be dragged, stays inside the window and keeps its place; a Bug note pinned on the
// contacts table (three fields; Feature and Question ask one) names no customer content and is saved as
// the member's private draft; Send, Send turns it into a ticket with no typing and no Khaga answer first.
// The support app's side (ticket queued, a staff reply, solved) is written straight into the isolated
// test database the way the link's definers do (PR C3), and the member sees the ticket chip, the status
// lines, the reply and the rating card. A notification's ?support=<id> link opens the panel on that
// conversation. A second test: a Question note goes to Khaga first and one tap hands it off; a plain
// chat does not take saved notes, refuses a file in the browser, and offers the four topics at once.
import { expect, test } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

let member: Workspace;
let asker: Workspace;
let tester: Workspace;
/** The made-up testing workspace on SUPPORT_TEST_CASE_ACCOUNTS (scripts/e2e-server.cjs). */
const TESTER_ACCOUNT = 'e2e0c0de-7e57-4ca5-8000-000000000001';
const run = Date.now().toString(36);
const question = `How do I import contacts from a CSV file? ${run}`;
const reply = `Open Contacts, then Import (${run}).`;

test.beforeAll(async () => {
  member = await seedWorkspace('khaga-support');
  asker = await seedWorkspace('khaga-support-q');
  await removeWorkspaces([TESTER_ACCOUNT]);
  tester = await seedWorkspace('khaga-support-tester', { accountId: TESTER_ACCOUNT });
});

test.afterAll(async () => {
  const seeded = [member, asker, tester].filter(Boolean);
  if (seeded.length) await removeWorkspaces(seeded.map((w) => w.accountId), seeded.map((w) => w.owner.id));
});

test('a member pins a bug note, sends it as a ticket in two taps, and follows the ticket to a rating', async ({ page }) => {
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

  // Annotate: the bar is there and can be dragged; it stays inside the window and keeps its place.
  // Khaga flies home as the panel closes.
  await panel.getByTestId('khaga-annotate').click();
  await expect(panel).toHaveCount(0);
  await expect(robot).toHaveCount(0);
  const bar = page.getByTestId('khaga-annotate-bar');
  await expect(bar).toBeVisible();
  const start = (await bar.boundingBox())!;
  const handle = (await bar.getByText('Click anything to add a note').boundingBox())!;
  const hx = handle.x + handle.width / 2;
  const hy = handle.y + handle.height / 2;
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.mouse.move(hx + 100, hy + 150, { steps: 8 });
  await page.mouse.up();
  const moved = (await bar.boundingBox())!;
  expect(Math.round(moved.x - start.x)).toBe(100);
  expect(Math.round(moved.y - start.y)).toBe(150);
  // Far past the bottom-right corner: it stops 8 px inside the window.
  const grab = (await bar.getByText('Click anything to add a note').boundingBox())!;
  await page.mouse.move(grab.x + 4, grab.y + 4);
  await page.mouse.down();
  await page.mouse.move(1439, 899, { steps: 8 });
  await page.mouse.up();
  const cornered = (await bar.boundingBox())!;
  expect(Math.round(cornered.x + cornered.width)).toBe(1440 - 8);
  expect(Math.round(cornered.y + cornered.height)).toBe(900 - 8);
  // Leave annotate and come back: it is where it was left.
  await bar.getByRole('button', { name: 'Done' }).click();
  await expect(bar).toHaveCount(0);
  await panel.getByTestId('khaga-annotate').click();
  await expect(bar).toBeVisible();
  const back = (await bar.boundingBox())!;
  expect([Math.round(back.x), Math.round(back.y)]).toEqual([Math.round(cornered.x), Math.round(cornered.y)]);

  // Pin a note on the contacts table body (a redacted region).
  const body = page.locator('[data-support-area="contacts.table"][data-support-redact]').first();
  await expect(body).toBeVisible();
  const box = (await body.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
  await page.mouse.click(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
  const card = page.getByTestId('khaga-note-card');
  await expect(card).toBeVisible();
  await expect(bar).toContainText('Write your note');
  // The screenshot is taken and shown before saving (or the note goes without one).
  await expect(card.getByTestId('khaga-shot-preview')).not.toContainText('Taking a screenshot', { timeout: 20_000 });
  // The note says where it is: the marked area's breadcrumb, never the rows' text.
  await expect(card.getByTestId('khaga-note-crumbs')).toHaveText('Contacts › People › Contacts table');
  // Feature and Question ask one thing; Bug asks three.
  await card.getByRole('radio', { name: 'Feature' }).click();
  await expect(card.getByLabel('What would you like to see?')).toBeVisible();
  await expect(card.getByTestId('khaga-note-report')).toHaveCount(0);
  await card.getByRole('radio', { name: 'Question' }).click();
  await expect(card.getByLabel("What's your question?")).toBeVisible();
  await expect(card.getByTestId('khaga-note-report')).toHaveCount(0);
  await card.getByRole('radio', { name: 'Bug' }).click();
  await expect(card.getByLabel("What's wrong?")).toBeVisible();
  await expect(card.getByLabel('What did you expect?')).toBeVisible();
  await expect(card.getByLabel('What happened instead?')).toBeVisible();
  await expect(card.getByLabel('What were you doing?')).toHaveCount(0);
  await card.getByLabel('What did you expect?').fill('My contacts in the table');
  await card.getByLabel("What's wrong?").fill(`The table is empty ${run}`);
  await card.getByRole('button', { name: 'Save note' }).click();
  await expect(card).toHaveCount(0);

  // The bar counts the note and offers Send once it is saved.
  await expect(bar).toContainText('1 note');
  const sendNotes = bar.getByTestId('khaga-annotate-send');
  await expect(sendNotes).toBeEnabled({ timeout: 30_000 });
  const drafts = await withDb(async (db) => (await db.query<{
    element: { tag: string; role: string | null; label: string | null }; path: string;
    details: { location?: { area: string; crumbs: string[]; files: string[]; route: string }; report?: { kind: string; did: string | null; expected: string | null }; page?: { device: string } };
  }>('SELECT element, path, details FROM support_drafts WHERE account_id = $1', [member.accountId])).rows);
  expect(drafts).toHaveLength(1);
  expect(drafts[0].path).toBe('/contacts');
  expect(drafts[0].element.label).toBeNull();
  expect(drafts[0].details.location).toMatchObject({ area: 'contacts.table', route: '/contacts' });
  expect(drafts[0].details.location!.crumbs.slice(0, 4)).toEqual(['Bodhinox Connect', 'Contacts', 'People', 'Contacts table']);
  expect(drafts[0].details.location!.files[0]).toBe('src/app/(dashboard)/contacts/page.tsx');
  expect(drafts[0].details.report).toMatchObject({ kind: 'bug', did: null, expected: 'My contacts in the table' });
  expect(drafts[0].details.page?.device).toBe('desktop');

  // Send, then Send in the box: straight to the team, nothing typed.
  await sendNotes.click();
  const sendBox = bar.getByTestId('khaga-note-send');
  await expect(sendBox).toContainText('Send 1 note');
  await expect(sendBox).toContainText('Goes straight to the Bodhinox team as a ticket.');
  // A customer workspace (not on SUPPORT_TEST_CASE_ACCOUNTS) has no test case field.
  await expect(sendBox.getByTestId('khaga-test-case')).toHaveCount(0);
  await sendBox.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(bar).toHaveCount(0, { timeout: 30_000 });
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('khaga-message-member')).toContainText(`The table is empty ${run}`);
  await expect(panel.getByTestId('support-annotation-card')).toContainText(/<[a-z0-9-]+\/>/);
  await expect(panel.getByTestId('support-annotation-crumbs')).toHaveText('Contacts › People › Contacts table');
  await expect(panel.getByTestId('support-annotation-kind')).toHaveText('Bug');
  await expect(panel.getByTestId('khaga-message-khaga')).toHaveText(/I have passed this to the Bodhinox team/);
  await expect(panel).not.toContainText('I could not find');
  await expect(panel.getByTestId('khaga-topic')).toHaveCount(0);
  await expect(panel.getByTestId('khaga-handoff')).toHaveCount(0);
  await expect(panel.getByTestId('khaga-ticket-creating')).toHaveText('Creating your ticket…');
  const conversation = await withDb(async (db) => (await db.query<{ id: string; topic: string; status: string; handed_off: boolean }>(
    'SELECT id, topic, status, handed_off_at IS NOT NULL AS handed_off FROM support_conversations WHERE account_id = $1', [member.accountId])).rows[0]);
  expect(conversation).toMatchObject({ topic: 'broken', status: 'open', handed_off: true });
  expect(await withDb(async (db) => (await db.query('SELECT 1 FROM support_drafts WHERE account_id = $1', [member.accountId])).rowCount)).toBe(0);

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

test('a question note goes to Khaga first; a plain chat offers the four topics at once', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, asker.owner);
  await page.goto('/contacts');
  await settled(page);
  const panel = page.getByTestId('khaga-panel');
  const bar = page.getByTestId('khaga-annotate-bar');
  const body = page.locator('[data-support-area="contacts.table"][data-support-redact]').first();
  const card = page.getByTestId('khaga-note-card');
  const pin = async (kind: 'Bug' | 'Question', label: string, text: string) => {
    await expect(body).toBeVisible();
    const box = (await body.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
    await page.mouse.click(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
    await expect(card).toBeVisible();
    await expect(card.getByTestId('khaga-shot-preview')).not.toContainText('Taking a screenshot', { timeout: 20_000 });
    await card.getByRole('radio', { name: kind }).click();
    await card.getByLabel(label).fill(text);
    await card.getByRole('button', { name: 'Save note' }).click();
    await expect(card).toHaveCount(0);
    await expect(bar.getByTestId('khaga-annotate-send')).toBeEnabled({ timeout: 30_000 });
  };
  const topicOf = (subject: string) => withDb(async (db) => (await db.query<{ topic: string | null }>(
    'SELECT topic FROM support_conversations WHERE account_id = $1 AND subject = $2', [asker.accountId, subject])).rows[0]?.topic);

  // A question note: Send, Send; Khaga answers first, and one tap hands it to a person.
  await page.getByTestId('khaga-launcher').click();
  await panel.getByTestId('khaga-annotate').click();
  await pin('Question', "What's your question?", question);
  await bar.getByTestId('khaga-annotate-send').click();
  await expect(bar.getByTestId('khaga-note-send')).toContainText('Khaga Support answers first. A person is one tap away.');
  await bar.getByTestId('khaga-note-send').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('khaga-message-member')).toContainText(question);
  await expect(panel.getByTestId('khaga-message-khaga').first()).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('khaga-topic')).toHaveCount(0);
  await panel.getByTestId('khaga-handoff').click();
  await expect(panel.getByTestId('khaga-handoff')).toHaveCount(0, { timeout: 20_000 });
  expect(await topicOf(question)).toBe('question');

  // A saved note stays out of a plain chat unless the member ticks it.
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await page.getByTestId('khaga-launcher').click();
  await panel.getByTestId('khaga-annotate').click();
  await pin('Bug', "What's wrong?", `Kept for later ${run}`);
  await bar.getByRole('button', { name: 'Done' }).click();
  await expect(panel).toBeVisible();
  await panel.getByTestId('khaga-ask').click();
  const composer = panel.getByTestId('khaga-composer');
  await expect(composer.getByRole('checkbox')).not.toBeChecked();
  // A file outside the allowlist is refused before any upload.
  await composer.locator('input[type=file]').setInputFiles({ name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await expect(page.getByText("logo.svg: this type of file can't be attached.")).toBeVisible();
  await expect(composer.getByTestId('khaga-file-chip')).toHaveCount(0);
  const chat = `Can I change my plan? ${run}`;
  await panel.getByLabel('Message').fill(chat);
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(panel.getByTestId('khaga-message-member')).toContainText(chat);
  await expect(panel.getByTestId('khaga-message-khaga').first()).toBeVisible({ timeout: 30_000 });
  // The four topics show at once; one tap hands the chat off with that topic.
  const topics = panel.getByTestId('khaga-topic');
  await expect(topics).toContainText('Talk to a person about');
  await expect(topics.getByRole('button')).toHaveCount(4);
  await topics.getByRole('button', { name: 'Billing' }).click();
  await expect(topics).toHaveCount(0, { timeout: 20_000 });
  expect(await topicOf(chat)).toBe('billing');
  expect(await withDb(async (db) => (await db.query('SELECT 1 FROM support_drafts WHERE account_id = $1', [asker.accountId])).rowCount)).toBe(1);
});

test('a tester adds a checked test case id to a bug note; wrong ids block Send', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, tester.owner);
  await page.goto('/contacts');
  await settled(page);

  await page.getByTestId('khaga-launcher').click();
  const panel = page.getByTestId('khaga-panel');
  await panel.getByTestId('khaga-annotate').click();
  const bar = page.getByTestId('khaga-annotate-bar');
  await expect(bar).toBeVisible();

  const body = page.locator('[data-support-area="contacts.table"][data-support-redact]').first();
  await expect(body).toBeVisible();
  const box = (await body.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
  await page.mouse.click(box.x + box.width / 2, box.y + Math.min(20, box.height / 2));
  const card = page.getByTestId('khaga-note-card');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('khaga-shot-preview')).not.toContainText('Taking a screenshot', { timeout: 20_000 });
  await card.getByRole('radio', { name: 'Bug' }).click();
  await card.getByLabel("What's wrong?").fill(`The pager is missing ${run}`);
  await card.getByRole('button', { name: 'Save note' }).click();
  await expect(card).toHaveCount(0);
  const open = bar.getByTestId('khaga-annotate-send');
  await expect(open).toBeEnabled({ timeout: 30_000 });
  await open.click();

  const sendBox = bar.getByTestId('khaga-note-send');
  const field = sendBox.getByTestId('khaga-test-case');
  const status = sendBox.getByTestId('khaga-test-case-status');
  const submit = sendBox.getByTestId('khaga-note-send-submit');
  await expect(field).toBeVisible();
  await expect(status).toHaveText('Internal testing only.');
  await expect(submit).toBeEnabled();

  // A wrong shape (typed lower case, shown upper case).
  await field.fill('con-p');
  await expect(field).toHaveValue('CON-P');
  await expect(status).toHaveText('A test case ID looks like CON-PPL-01.');
  await expect(submit).toBeDisabled();
  // A test case of another module.
  await field.fill('INB-LIST-02');
  await expect(status).toContainText('INB-LIST-02 is a test case for Inbox', { timeout: 15_000 });
  await expect(status).toContainText('but this note is on Contacts');
  await expect(submit).toBeDisabled();
  // An id the Quality Hub does not have.
  await field.fill('CON-XXX-99');
  await expect(status).toHaveText('No test case has this ID. Check it in the Quality Hub.', { timeout: 15_000 });
  await expect(submit).toBeDisabled();
  // A valid one.
  await field.fill('CON-PPL-01');
  await expect(status).toHaveText('CON-PPL-01 · Table loads with columns, count and pager · Contacts', { timeout: 15_000 });
  await expect(submit).toBeEnabled();
  await submit.click();

  await expect(bar).toHaveCount(0, { timeout: 30_000 });
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('support-annotation-test-case')).toHaveText('CON-PPL-01');
  const annotations = await withDb(async (db) => (await db.query<{ annotations: { test_case?: { id: string; module: { id: string } } }[] }>(
    "SELECT annotations FROM support_messages WHERE account_id = $1 AND author = 'member'", [tester.accountId])).rows[0].annotations);
  expect(annotations[0].test_case).toMatchObject({ id: 'CON-PPL-01', module: { id: 'contacts' } });
  const linked = await withDb(async (db) => (await db.query<{ data: { messages: { annotations: { test_case?: { id: string } }[] }[] } }>(
    "SELECT payload->'data' AS data FROM support_link_outbox WHERE account_id = $1 AND kind = 'ticket.created'", [tester.accountId])).rows[0].data);
  expect(linked.messages.flatMap((m) => m.annotations).some((a) => a.test_case?.id === 'CON-PPL-01')).toBe(true);
});
