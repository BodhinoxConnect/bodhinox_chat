import { describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { createLeadTask, createTask, listLeadTasks, MAX_TASK_NOTE, openTaskCountsByDeal, taskVisibleSql } from './core';
import { SESSION_ROLE_SQL, SESSION_USER_SQL } from '@/lib/inbox/inbox-scope';

const A = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const fake = (rows: unknown[] = [{ id: 't' }]) => {
  const run = vi.fn(async (sql: string, ...values: unknown[]) => { void sql; void values; return rows; });
  return { tx: { $queryRawUnsafe: run, $queryRaw: async () => rows } as unknown as TenantTransaction, run };
};

describe('createLeadTask', () => {
  it('trims the note, reads the reminder and always makes a manual task', async () => {
    const { tx, run } = fake();
    await createLeadTask(tx, A, U, { title: ' Call ', kind: 'deal_closing', note: '  ', remind_at: '2026-12-20T09:00:00+05:30' });
    const [sql, title, note, due, remind] = run.mock.calls[0];
    expect(sql).toContain("VALUES('manual'");
    expect([title, note, due, remind]).toEqual(['Call', null, null, new Date('2026-12-20T03:30:00Z')]);
  });
  it.each([
    [{ title: 'x', note: 'n'.repeat(MAX_TASK_NOTE + 1) }, 'note'],
    [{ title: 'x', note: 5 }, 'note'],
    [{ title: 'x', remind_at: 'soon' }, 'remind_at'],
    [{ title: 'x', appointment_id: A }, 'appointment_id'],
    [{ title: 'x', deal_id: 'nope' }, 'deal_id'],
    [{ title: ' ' }, 'title'],
  ])('refuses %o', async (body, field) => {
    const { tx, run } = fake();
    await expect(createLeadTask(tx, A, U, body)).rejects.toMatchObject({ field });
    expect(run).not.toHaveBeenCalled();
  });
});

it.each([['tasks_deal_fkey', 'deal_id'], ['tasks_conversation_fkey', 'conversation_id'], ['tasks_message_fkey', 'message_id'],
  ['tasks_assigned_to_fkey', 'assigned_to']])('a link lost before the insert (%s) names %s', async (key, field) => {
  const { tx, run } = fake();
  run.mockRejectedValue(new Error(`violates foreign key constraint "${key}"`));
  await expect(createLeadTask(tx, A, U, { title: 'x' })).rejects.toMatchObject({ field });
});

it('the appointment route\'s createTask ignores the lead fields', async () => {
  const { tx, run } = fake();
  await createTask(tx, A, U, { title: 'x', note: 5, remind_at: 'soon', conversation_id: 'nope' });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).not.toMatch(/note|remind_at|conversation_id/);
});

describe('openTaskCountsByDeal', () => {
  it('asks nothing for no deals', async () => {
    const { tx, run } = fake();
    expect((await openTaskCountsByDeal(tx, A, [])).size).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });
  it('counts open tasks in one query with the chat visibility rule', async () => {
    const { tx, run } = fake([{ deal_id: 'd1', open: 2 }]);
    expect([...await openTaskCountsByDeal(tx, A, ['d1', 'd2'])]).toEqual([['d1', 2]]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toContain(taskVisibleSql(SESSION_USER_SQL, SESSION_ROLE_SQL));
    expect(run.mock.calls[0].slice(1)).toEqual([A, ['d1', 'd2']]);
  });
});

describe('listLeadTasks', () => {
  it.each([[undefined, 100], [NaN, 100], [0, 1], [2.9, 2], [9999, 200]])('limit %s reads %i rows', async (limit, rows) => {
    const { tx, run } = fake([]);
    await listLeadTasks(tx, A, { limit });
    expect(run.mock.calls[0][0]).toMatch(new RegExp(`LIMIT ${rows}$`));
  });
  it('never shows a number as a contact\'s or deal\'s name', async () => {
    const { tx } = fake([{ id: 't', contact_name: '+91 98765 43210', deal_title: 'Villa 12' }]);
    expect((await listLeadTasks(tx, A))[0]).toMatchObject({ contact_name: null, deal_title: 'Villa 12' });
  });
  it('a malformed id matches nothing', async () => {
    const { tx, run } = fake();
    expect(await listLeadTasks(tx, A, { dealId: 'nope' })).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});
