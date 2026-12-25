// Khaga Support's organised Messages tab and the /support page. Five threads are written straight into the
// isolated test database for the signed-in member (as the support link's definers would): a ticket waiting
// on the member (CS-0101, billing), a ticket in the queue (CS-0102), a chat Khaga could not answer, and a
// resolved ticket with an unseen status line (CS-0103); a sixth thread belongs to another workspace and must
// never show. The panel sorts them into Waiting on you, Open and a closed-up Resolved; the expand button
// opens /support, where search and filters run in the browser, the selected thread lives in ?c=, the details
// panel reads the loaded thread, and the page works at 320 px and in dark mode. Signed out, /support goes to
// the login page.
import { expect, test, type Page } from '@playwright/test';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

let member: Workspace;
let other: Workspace;
const run = Date.now().toString(36);
const subject = {
  a: `Invoice total looks wrong ${run}`,
  b: `Send button keeps spinning ${run}`,
  c: `Where do tags come from ${run}`,
  d: `Old export question ${run}`,
  e: `Another workspace secret thread ${run}`,
};
const ids: Record<'a' | 'b' | 'c' | 'd' | 'e', string> = { a: '', b: '', c: '', d: '', e: '' };

test.beforeAll(async () => {
  member = await seedWorkspace('support-page');
  other = await seedWorkspace('support-page-other');
  await withDb(async (db) => {
    // One thread and its first member message; minutes: how long ago the last activity was.
    const thread = async (w: Workspace, s: string, minutes: number, cols: Record<string, unknown>) => {
      const fields = { account_id: w.accountId, user_id: w.owner.id, subject: s, ...cols };
      const names = Object.keys(fields);
      const id = (await db.query<{ id: string }>(
        `INSERT INTO support_conversations(${names.join(', ')}, last_message_at)
         VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}, now() - make_interval(mins => ${minutes})) RETURNING id::text`,
        Object.values(fields))).rows[0].id;
      await db.query(`INSERT INTO support_messages(account_id, conversation_id, author, user_id, body, created_at)
        VALUES ($1, $2, 'member', $3, $4, now() - make_interval(mins => ${minutes + 1}))`, [w.accountId, id, w.owner.id, s]);
      return id;
    };
    const handed = { status: 'open', handed_off_at: new Date() };
    ids.a = await thread(member, subject.a, 5, { ...handed, topic: 'billing', ticket_key: 'CS-0101', ticket_status: 'pending', last_author: 'system' });
    ids.b = await thread(member, subject.b, 6, { ...handed, topic: 'broken', ticket_key: 'CS-0102', ticket_status: 'new', last_author: 'system' });
    ids.c = await thread(member, subject.c, 7, { last_author: 'khaga' });
    await db.query(`INSERT INTO support_messages(account_id, conversation_id, author, body, notice, created_at)
      VALUES ($1, $2, 'khaga', 'I could not find an answer.', 'no_answer', now() - interval '7 minutes')`, [member.accountId, ids.c]);
    // Resolved by the support app a minute ago; the member last looked an hour ago.
    ids.d = await thread(member, subject.d, 1, {
      status: 'resolved', handed_off_at: new Date(), resolved_at: new Date(), topic: 'question', ticket_key: 'CS-0103', ticket_status: 'solved',
      last_author: 'system', member_seen_at: new Date(Date.now() - 3_600_000),
    });
    await db.query(`INSERT INTO support_messages(account_id, conversation_id, author, body, system_event, created_at)
      VALUES ($1, $2, 'system', 'Your ticket was resolved.', 'ticket_solved', now() - interval '1 minute')`, [member.accountId, ids.d]);
    ids.e = await thread(other, subject.e, 2, { ...handed, topic: 'billing', ticket_key: 'CS-0104', ticket_status: 'pending', last_author: 'staff' });
  });
});

test.afterAll(async () => {
  const seeded = [member, other].filter(Boolean);
  if (seeded.length) await removeWorkspaces(seeded.map((w) => w.accountId), seeded.map((w) => w.owner.id));
});

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test('Messages in sections, then the /support page with search, filters, details, 320 px and dark mode', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, member.owner);
  await page.goto('/dashboard');
  await settled(page);

  // 1. The panel's Messages tab: Waiting on you (a, c), Open (b), Resolved open with "1 new".
  await page.getByTestId('khaga-launcher').click();
  const panel = page.getByTestId('khaga-panel');
  const tabs = panel.getByRole('navigation');
  await tabs.getByRole('button', { name: 'Messages' }).click();
  const waiting = panel.getByTestId('khaga-group-waiting');
  await expect(waiting).toContainText(subject.a);
  await expect(waiting).toContainText(subject.c);
  await expect(waiting.getByTestId('khaga-state-chip')).toHaveAttribute('data-state', 'needsPerson');
  await expect(waiting).toContainText('Needs a person');
  await expect(panel.getByTestId('khaga-group-open')).toContainText(subject.b);
  const resolved = panel.getByTestId('khaga-group-resolved');
  await expect(resolved).toHaveAttribute('aria-expanded', 'true');
  await expect(resolved).toContainText('1 new');
  await expect(tabs.locator('.bg-red-500')).toHaveCount(1);
  // Reading the resolved thread clears its news: back on the list, Resolved closes and the tab dot goes.
  await panel.getByTestId('khaga-conversation').filter({ hasText: subject.d }).click();
  await expect(panel.getByTestId('khaga-message-system')).toHaveText('Your ticket was resolved.');
  await expect(panel.getByTestId('khaga-thread-expand')).toHaveAttribute('href', `/support?c=${ids.d}`);
  await panel.getByRole('button', { name: 'Back' }).click();
  await expect(resolved).toHaveAttribute('aria-expanded', 'false');
  await expect(resolved).not.toContainText('new');
  await expect(tabs.locator('.bg-red-500')).toHaveCount(0);
  await expect(panel.getByText(subject.d)).toHaveCount(0);

  // 2. Expand: the /support page, the panel closed, and the page's own title names it (the header no longer repeats it).
  await panel.getByTestId('khaga-expand').click();
  await expect(page).toHaveURL(/\/support$/);
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Support' })).toBeVisible();
  await expect(page.locator('[data-support-area="shell.header"]')).toBeVisible();

  // 3. The same groups; another workspace's thread is nowhere.
  const list = page.locator('[data-support-area="support.list"]');
  const rows = list.getByTestId('khaga-conversation');
  await expect(page.getByTestId('support-group-waiting')).toContainText(subject.a);
  await expect(page.getByTestId('support-group-waiting')).toContainText(subject.c);
  await expect(page.getByTestId('support-group-open')).toContainText(subject.b);
  await expect(page.getByTestId('support-group-resolved')).toContainText(subject.d);
  await expect(rows).toHaveCount(4);
  await expect(page.getByText(subject.e)).toHaveCount(0);
  await expect(page.getByText('CS-0104')).toHaveCount(0);
  // Every row is the viewer's own: no Mine / Everyone switch.
  await expect(page.getByTestId('support-scope')).toHaveCount(0);

  // 4. Search, status, topic and Clear filters, all in the browser.
  const search = page.getByTestId('support-search');
  await search.fill('cs-0101');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(subject.a);
  await search.fill('');
  await expect(rows).toHaveCount(4);
  await page.getByTestId('support-status').getByRole('tab', { name: /Resolved/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(subject.d);
  await page.getByTestId('support-status').getByRole('tab', { name: /All/ }).click();
  await page.getByTestId('support-topic').selectOption('billing');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(subject.a);
  await page.getByTestId('support-topic').selectOption('all');
  await search.fill(`nothing matches ${run}`);
  await expect(list).toContainText('No conversations match.');
  await list.getByRole('button', { name: 'Clear filters' }).click();
  await expect(rows).toHaveCount(4);
  await expect(search).toHaveValue('');

  // 5. Pick (a): ?c= in the URL, its thread, and its details; a reload keeps it.
  const details = page.getByTestId('support-details');
  const thread = page.locator('[data-support-area="support.thread"]');
  await rows.filter({ hasText: subject.a }).click();
  await expect(page).toHaveURL(new RegExp(`/support\\?c=${ids.a}$`));
  await expect(thread.getByTestId('khaga-message-member')).toContainText(subject.a);
  await expect(details).toContainText('CS-0101');
  await expect(details).toContainText('Waiting on you');
  await expect(details).toContainText('Billing');
  await page.reload();
  await expect(details).toContainText('CS-0101', { timeout: 20_000 });
  await expect(rows.filter({ hasText: subject.a })).toHaveAttribute('aria-current', 'true');
  await expect(thread.getByTestId('khaga-message-member')).toContainText(subject.a);
  // The page's own markers, and the redaction of everything that can hold what a member pasted.
  for (const area of ['support.page', 'support.filters', 'support.list', 'support.thread', 'support.details'])
    await expect(page.locator(`[data-support-area="${area}"]`)).toHaveCount(1);
  await expect(thread).toHaveAttribute('data-support-redact', '');
  await expect(details).toHaveAttribute('data-support-redact', '');

  // 6. Mark (b) resolved: it moves under Resolved, and "Write a reply" focuses the composer.
  await rows.filter({ hasText: subject.b }).click();
  await expect(details).toContainText('CS-0102');
  await thread.getByRole('button', { name: 'Mark resolved' }).click();
  await expect(page.getByTestId('support-group-resolved')).toContainText(subject.b, { timeout: 20_000 });
  await expect(details).toContainText('Resolved. Write again to reopen it.');
  await details.getByRole('button', { name: 'Write a reply' }).click();
  await expect(thread.locator('textarea')).toBeFocused();
  expect(await withDb(async (db) => (await db.query<{ status: string }>(
    'SELECT status FROM support_conversations WHERE id = $1', [ids.b])).rows[0].status)).toBe('resolved');

  // 8. Dark mode: the list, the thread and the details all show.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
  await page.goto(`/support?c=${ids.a}`);
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  await expect(rows.first()).toBeVisible({ timeout: 20_000 });
  await expect(thread.getByTestId('khaga-message-member')).toBeVisible();
  await expect(details).toContainText('CS-0101');
  await page.screenshot({ path: test.info().outputPath('support-page-dark.png') });

  // 7. At 320 x 640: nothing scrolls sideways on the list, the thread, or with the details sheet open.
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/support');
  await expect(rows.first()).toBeVisible({ timeout: 20_000 });
  await expect(thread).toBeHidden();
  expect(await fits(page)).toBe(true);
  await rows.filter({ hasText: subject.a }).click();
  await expect(thread.getByTestId('khaga-message-member')).toBeVisible();
  await expect(list).toBeHidden();
  expect(await fits(page)).toBe(true);
  await thread.getByTestId('support-details-open').click();
  await expect(details).toContainText('CS-0101');
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('support-page-320-details.png') });
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await thread.getByRole('button', { name: 'Back' }).click();
  await expect(list).toBeVisible();
  await expect(page).toHaveURL(/\/support$/);
  expect(await fits(page)).toBe(true);
});

test('signed out, /support goes to the login page', async ({ page }) => {
  await page.goto('/support');
  await expect(page).toHaveURL(/\/login/);
});
