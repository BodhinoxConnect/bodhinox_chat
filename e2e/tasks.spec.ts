import { expect, test } from '@playwright/test';
import { fixtures, login } from './fixtures';

// TASKS_ON_LEADS_ENABLED is on in scripts/e2e-server.cjs; with it off the page and the tab are covered by unit tests.
test('an agent adds a task with a reminder, opens it from its link and marks it done', async ({ page }, info) => {
  const { runId, users } = fixtures();
  const title = `Call about the quote ${runId}-${info.retry}`;
  await login(page, users.agent);
  await page.goto('/pipelines');
  await page.getByTestId('section-tabs').filter({ visible: true }).getByRole('link', { name: 'Tasks', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByTestId('my-tasks')).toBeVisible();

  await page.getByRole('button', { name: 'New task' }).click();
  const form = page.getByTestId('task-form');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Note', { exact: true }).fill('Ask which size they need');
  await form.getByLabel('Due date').fill('2099-01-15');
  await form.getByLabel('Remind me on').fill('2099-01-14');
  await form.getByLabel('Reminder time').fill('10:30');
  const created = page.waitForResponse((r) => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
  await form.getByRole('button', { name: 'Save' }).click();
  const { item } = (await (await created).json()) as { item: { id: string; due_at: string; remind_at: string } };
  expect(item.due_at).toBe('2099-01-15T00:00:00.000Z');

  const upcoming = page.getByRole('region', { name: 'Upcoming' });
  await expect(upcoming.getByTestId('task-row').filter({ hasText: title })).toContainText('Ask which size they need');

  // Editing the note alone keeps the due day and the exact reminder.
  await upcoming.getByTestId('task-row').filter({ hasText: title }).getByRole('button', { name: 'Edit task' }).click();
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
