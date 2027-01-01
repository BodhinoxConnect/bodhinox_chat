import { describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { conversationIdVisibleSql, SESSION_ROLE_SQL, SESSION_USER_SQL } from '@/lib/inbox/inbox-scope';
import { createTicket, getTicket, listTickets, ticketVisibleSql, updateTicket } from './core';
import { customerTicketsEnabled, flowTicketStepEnabled } from './flag';
import { flowTicketProblem, MAX_TICKET_DESCRIPTION, MAX_TICKET_SUBJECT } from './types';

const A = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const T = '33333333-3333-4333-8333-333333333333';
const C = '44444444-4444-4444-8444-444444444444';
const row = (over: object = {}) => ({
  id: T, number: 7, subject: 'Broken lamp', description: null, status: 'open', priority: 'normal', due_at: null, assigned_to: null, team_id: null,
  contact_id: null, conversation_id: C, message_id: null, created_by: U, solved_at: null, closed_at: null, ...over,
});
/** Answers every query with `rows` and records it, the history insert apart; events are the parsed rows of that insert, jobs the queued ones. */
const fake = (rows: unknown[] = [row()]) => {
  const run = vi.fn(async (sql: string, ...values: unknown[]) => { void sql; void values; return rows; });
  const history = vi.fn(async (sql: string, ...values: unknown[]) => { void sql; return (JSON.parse(values[2] as string) as { kind: string }[]).map(({ kind }) => ({ id: `event-${kind}`, kind })); });
  const queue = vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => { void sql; void values; return 1; });
  const tx = {
    $queryRawUnsafe: (sql: string, ...values: unknown[]) => (sql.startsWith('INSERT INTO ticket_events') ? history : run)(sql, ...values),
    $queryRaw: vi.fn(async () => [{ number: 7 }]), $executeRaw: queue,
  } as unknown as TenantTransaction;
  return { tx, run, history, events: () => history.mock.calls.flatMap((call) => JSON.parse(call[3] as string)),
    jobs: () => queue.mock.calls.map((call) => [call[1], JSON.parse(call[3] as string)]) };
};

it('the flow action (backlog 179) needs both switches at exactly "true", and a fixed subject', () => {
  expect(flowTicketStepEnabled({ FLOW_TICKET_STEP_ENABLED: 'true', CUSTOMER_TICKETS_ENABLED: 'true' })).toBe(true);
  for (const env of [{}, { FLOW_TICKET_STEP_ENABLED: 'true' }, { CUSTOMER_TICKETS_ENABLED: 'true' }, { FLOW_TICKET_STEP_ENABLED: '1', CUSTOMER_TICKETS_ENABLED: 'true' }])
    expect(flowTicketStepEnabled(env)).toBe(false);
  const good = { subject: 'Repair', priority: 'normal' };
  for (const action of [good, { ...good, team_id: T }]) expect(flowTicketProblem(action)).toBeNull();
  for (const subject of [undefined, '', '  ', 'x'.repeat(MAX_TICKET_SUBJECT + 1), 'About {{vars.what}}']) expect(flowTicketProblem({ ...good, subject })).toBe('subject');
  for (const over of [{ priority: undefined }, { priority: 'now' }, { team_id: 'x' }, { team_id: null }]) expect(flowTicketProblem({ ...good, ...over })).toBe('invalid');
});

it('is on only for exactly "true"', () => {
  for (const value of [undefined, '', '1', 'TRUE', 'true ']) expect(customerTicketsEnabled({ CUSTOMER_TICKETS_ENABLED: value })).toBe(false);
  expect(customerTicketsEnabled({ CUSTOMER_TICKETS_ENABLED: 'true' })).toBe(true);
});

it('a ticket follows its chat, and after the chat is deleted only its assignee and creator (and owners and admins)', () => {
  const sql = ticketVisibleSql('app_user_id()', 'the_role');
  expect(sql).toContain(conversationIdVisibleSql('tickets.conversation_id', 'app_user_id()', 'the_role'));
  expect(sql).toMatch(/ELSE the_role NOT IN \('agent','viewer'\)\s+OR COALESCE\(tickets\.assigned_to = app_user_id\(\), false\) OR COALESCE\(tickets\.created_by = app_user_id\(\), false\)/);
});

describe('createTicket', () => {
  const ok = { subject: 'x', conversation_id: C };
  it.each([
    [{ ...ok, subject: '  ' }, 'subject'],
    [{ ...ok, subject: 's'.repeat(MAX_TICKET_SUBJECT + 1) }, 'subject'],
    [{ ...ok, description: 'd'.repeat(MAX_TICKET_DESCRIPTION + 1) }, 'description'],
    [{ ...ok, description: 5 }, 'description'],
    [{ ...ok, priority: 'huge' }, 'priority'],
    [{ ...ok, due_at: 'soon' }, 'due_at'],
    [{ ...ok, assigned_to: 'nope' }, 'assigned_to'],
    [{ ...ok, team_id: 'nope' }, 'team_id'],
    [{ subject: 'x', conversation_id: 'nope' }, 'conversation_id'],
    [{ subject: 'x' }, 'conversation_id'],
  ])('refuses %# on its field and reads nothing', async (body, field) => {
    const { tx, run } = fake();
    await expect(createTicket(tx, A, U, body)).rejects.toMatchObject({ code: 'invalid', field });
    expect(run).not.toHaveBeenCalled();
  });
  it('refuses a body that is not an object', async () => {
    for (const body of [null, 'x', []]) await expect(createTicket(fake().tx, A, U, body)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('takes a number only once the chat is found', async () => {
    const { tx } = fake([]);
    await expect(createTicket(tx, A, U, { subject: 'x', message_id: T })).rejects.toMatchObject({ field: 'message_id' });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
  it('trims, defaults the priority and writes one created event', async () => {
    const { tx, run, events, jobs } = fake([{ id: C, contact_id: null }]);
    await createTicket(tx, A, U, { subject: ' Lamp ', description: '  ', conversation_id: C, status: 'closed', number: 99 });
    expect(run.mock.calls[1].slice(1)).toEqual([7, 'Lamp', null, 'normal', null, null, null, U, null, C, null, null, null]);
    expect(events()).toEqual([{ kind: 'created', from_value: null, to_value: null }]);
    expect(jobs()).toEqual([['tickets.event', { ticketId: expect.any(String), eventId: 'event-created', kind: 'created' }]]);
  });
  it.each([['contact', 'conversation_id'], ['conversation', 'conversation_id'], ['message', 'message_id'], ['assignee', 'assigned_to'], ['team', 'team_id']])(
    'a %s lost before the insert names %s', async (key, field) => {
      const { tx, run } = fake([{ id: C, contact_id: null }]);
      run.mockResolvedValueOnce([{ id: C, contact_id: null }]).mockRejectedValueOnce(new Error(`violates foreign key constraint "tickets_${key}_fkey"`));
      await expect(createTicket(tx, A, U, ok)).rejects.toMatchObject({ field });
    });
  it('passes any other database error on', async () => {
    const { tx, run } = fake();
    run.mockResolvedValueOnce([{ id: C, contact_id: null }]).mockRejectedValueOnce(new Error('connection lost'));
    await expect(createTicket(tx, A, U, ok)).rejects.toThrow('connection lost');
  });
});

describe('updateTicket', () => {
  it('a closed ticket never changes', async () => {
    const { tx, run, history } = fake([row({ status: 'closed' })]);
    await expect(updateTicket(tx, A, U, T, { status: 'open' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(history).not.toHaveBeenCalled();
  });
  it('one that is not there or not visible is not found', async () => {
    await expect(updateTicket(fake([]).tx, A, U, T, { status: 'open' })).rejects.toMatchObject({ code: 'not_found' });
  });
  it('writes nothing when nothing changes', async () => {
    const due = new Date('2027-01-05T00:00:00Z');
    const { tx, run, history } = fake([row({ due_at: due, assigned_to: U })]);
    for (const body of [{}, { subject: ' Broken lamp ', description: '', status: 'open', due_at: '2027-01-05T00:00:00Z', assigned_to: U.toUpperCase(), team_id: null, number: 9 }])
      expect(await updateTicket(tx, A, U, T, body)).toMatchObject({ number: 7 });
    expect(run.mock.calls.every(([sql]) => sql.startsWith('SELECT'))).toBe(true);
    expect(history).not.toHaveBeenCalled();
  });
  it('one event per changed field; a text change stores no text', async () => {
    const { tx, run, history, events, jobs } = fake();
    await updateTicket(tx, A, U, T, { status: 'solved', priority: 'high', assigned_to: U, due_at: '2027-01-05T00:00:00Z', subject: 'secret one', description: 'secret two' });
    expect(events()).toEqual([
      { kind: 'status', from_value: 'open', to_value: 'solved' },
      { kind: 'priority', from_value: 'normal', to_value: 'high' },
      { kind: 'assignee', from_value: null, to_value: U },
      { kind: 'due', from_value: null, to_value: '2027-01-05T00:00:00.000Z' },
      { kind: 'subject', from_value: null, to_value: null },
      { kind: 'description', from_value: null, to_value: null },
    ]);
    expect(JSON.stringify(history.mock.calls)).not.toContain('secret');
    // One webhook job, for the status change only (v2.2-e).
    expect(jobs()).toEqual([['tickets.event', { ticketId: T, eventId: 'event-status', kind: 'status_changed' }]]);
    const update = run.mock.calls[1][0];
    expect(update).toContain("solved_at=CASE WHEN $5 IN ('solved','closed') THEN COALESCE(solved_at, now()) END");
    expect(update).toContain("closed_at=CASE WHEN $5='closed' THEN now() END");
  });
  it.each([[{ status: 'done' }, 'status'], [{ priority: null }, 'priority'], [{ subject: '' }, 'subject'], [{ due_at: 5 }, 'due_at'], [{ team_id: 'x' }, 'team_id']])(
    'refuses %o', async (body, field) => {
      await expect(updateTicket(fake().tx, A, U, T, body)).rejects.toMatchObject({ field });
    });
});

describe('listTickets', () => {
  it.each([[undefined, 100], [NaN, 100], [0, 1], [2.9, 2], [9999, 200]])('limit %s reads %i rows', async (limit, rows) => {
    const { tx, run } = fake([]);
    await listTickets(tx, A, { limit });
    // One more, to know whether a next page exists.
    expect(run.mock.calls[0][0]).toMatch(new RegExp(`LIMIT ${rows + 1}$`));
    expect(run.mock.calls[0][0]).toContain(ticketVisibleSql(SESSION_USER_SQL, SESSION_ROLE_SQL));
  });
  it('a malformed id matches nothing', async () => {
    const { tx, run } = fake();
    for (const filter of [{ id: 'x' }, { contactId: 'x' }, { conversationId: 'x' }]) expect(await listTickets(tx, A, filter)).toEqual([]);
    await expect(getTicket(tx, A, 'x')).rejects.toMatchObject({ code: 'not_found' });
    expect(run).not.toHaveBeenCalled();
  });
});
