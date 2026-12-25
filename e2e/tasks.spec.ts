import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';
import { pickTomorrow } from './ui';

// TASKS_ON_LEADS_ENABLED is on in scripts/e2e-server.cjs; with it off the page and the tab are covered by unit tests.
test('an agent adds a task with a reminder, opens it from its link and marks it done', async ({ page }, info) => {
  const { runId, users } = fixtures();
  const title = `Call about the quote ${runId}-${info.retry}`;
  await login(page, users.agent);
  await page.goto('/pipelines');
  await page.getByTestId('section-tabs').filter({ visible: true }).getByRole('link', { name: 'Tasks', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByTestId('my-tasks')).toBeVisible();

  await page.getByRole('button', { name: 'Add task' }).click();
  const form = page.getByTestId('task-form');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Note', { exact: true }).fill('Ask which size they need');
  const day = await pickTomorrow(page, 'Due date');
  await pickTomorrow(page, 'Remind me on');
  // The wheel: typed digits set the hour (the reminder starts at 9:00).
  await form.getByRole('button', { name: /^Reminder time: / }).click();
  await page.getByRole('spinbutton').first().press('8');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(form.getByRole('button', { name: /^Reminder time: 8:00/ })).toBeVisible();
  const created = page.waitForResponse((r) => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
  await form.getByRole('button', { name: 'Save' }).click();
  const { item } = (await (await created).json()) as { item: { id: string; due_at: string; remind_at: string } };
  expect(item.due_at).toBe(`${day}T00:00:00.000Z`);

  const upcoming = page.getByRole('region', { name: 'Upcoming' });
  await expect(upcoming.getByTestId('task-row').filter({ hasText: title })).toContainText('Ask which size they need');

  // Editing the note alone keeps the due day and the exact reminder.
  await upcoming.getByTestId('task-row').filter({ hasText: title }).locator('[aria-haspopup="menu"]').click();
  await page.getByRole('menuitem', { name: 'Edit task' }).click();
  await form.getByLabel('Note', { exact: true }).fill('Size agreed');
  const edited = page.waitForResponse((r) => r.url().endsWith(`/api/tasks/${item.id}`) && r.request().method() === 'PATCH');
  await form.getByRole('button', { name: 'Save' }).click();
  expect((await (await edited).json()).item).toMatchObject({ note: 'Size agreed', due_at: item.due_at, remind_at: item.remind_at });
  await expect(form).toHaveCount(0);

  // The link a reminder notification carries.
  await page.goto(`/tasks?task=${item.id}`);
  const row = page.getByTestId('task-row').filter({ hasText: title });
  await expect(row).toHaveAttribute('aria-current', 'true');
  await row.getByRole('button', { name: 'Mark done' }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole('radio', { name: 'Done' }).click();
  await expect(row).toBeVisible();
});

// v1.3-i: the same tasks from the deal panel and card, a message, the contact panel and the chat header.
test('an agent adds a task from a deal and from a message, and marks it done in the chat', async ({ page }, info) => {
  const { accountA, runId, users } = fixtures();
  const key = `${runId}-${info.retry}`;
  const db = await testDatabase();
  let deal: string, chat: string;
  try {
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
    const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)',
      [accountA, users.owner.id, `Task lead ${key}`, `9188${info.retry}${String(parseInt(runId, 16) % 1e7).padStart(7, '0')}`]);
    chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,assigned_agent_id) VALUES($1,$2,$3,'open','hi',now(),$4)",
      [accountA, users.owner.id, contact, users.agent.id]);
    await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text',$3)", [accountA, chat, `Please call ${key}`]);
    const pipeline = await one('INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,$3)', [accountA, users.owner.id, `Tasks ${key}`]);
    const stage = await one("INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1,$2,'New',0)", [accountA, pipeline]);
    deal = await one('INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title) VALUES($1,$2,$3,$4,$5,$6)', [accountA, users.owner.id, pipeline, stage, contact, `Villa ${key}`]);
  } finally {
    await db.end();
  }
  await login(page, users.agent);
  const form = page.getByTestId('task-form');
  const add = async (title: string) => {
    await expect(form.getByLabel('Title', { exact: true })).toHaveValue('');
    await form.getByLabel('Title', { exact: true }).fill(title);
    const created = page.waitForResponse((r) => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
    await form.getByRole('button', { name: 'Save' }).click();
    const { item } = (await (await created).json()) as { item: Record<string, unknown> };
    await expect(form).toHaveCount(0);
    return item;
  };

  await page.goto(`/pipelines?deal=${deal}`);
  await page.getByRole('button', { name: 'Add task' }).click();
  expect(await add(`Quote ${key}`)).toMatchObject({ deal_id: deal });
  await expect(page.getByTestId('lead-task')).toContainText(`Quote ${key}`);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('deal-open-tasks')).toHaveText(/1/);

  await page.goto(`/whatsapp/inbox?c=${chat}`);
  // The button shows on hover only, and the thread may still move under the pointer while it loads.
  await expect(async () => {
    await page.locator('[data-thread-channel]').getByText(`Please call ${key}`).hover();
    await page.getByRole('button', { name: 'Create task' }).click({ timeout: 1_000 });
  }).toPass();
  expect(await add(`Call ${key}`)).toMatchObject({ conversation_id: chat, message_id: expect.any(String) });

  // The contact panel lists the deal's task too; the header counts only the chat's.
  const section = page.locator('[data-panel-section="tasks"]').filter({ visible: true });
  await page.locator('[data-thread-panel]').click();
  await section.locator('summary').click();
  await expect(section.getByTestId('lead-task')).toHaveCount(2);
  const chip = page.getByRole('button', { name: '1 open task' });
  await expect(chip).toBeVisible();
  await section.getByTestId('lead-task').filter({ hasText: `Call ${key}` }).getByRole('button', { name: 'Mark done' }).click();
  await expect(section.getByTestId('lead-task')).toHaveCount(1);
  await expect(chip).toHaveCount(0);
});
