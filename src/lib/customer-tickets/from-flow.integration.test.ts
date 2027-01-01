// Backlog 179 on PostgreSQL: the flow action "Create ticket". One ticket for each sent form and contact, whatever repeats; without a
// form one for each run and action; the worker may add nothing else; the answers are read from the chat by the chat's own rules.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { runActions } from '@/lib/flows/nodes/actions';
import type { FlowAction, FlowRunRow } from '@/lib/flows/types';
import { withJobScope } from '@/lib/jobs/scope';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { createFormSession } from '@/lib/whatsapp/forms/sessions';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { createTicket } from './core';
import { handleTicketEventJob } from './webhook-events';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const id = async (sql: string, values: unknown[] = []) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;
const seed = String(Date.now()).slice(-8);
const TICKET = { type: 'create_ticket', subject: 'Repair request', priority: 'high' } as const;
type Run = FlowRunRow & Record<string, unknown>;
type Person = { contact: string; chat: string };
let a: TenantFixture, b: TenantFixture, form = '', team = '', n = 0;

describe.skipIf(!fixtureDatabaseUrls())('"Create ticket" flow action (backlog 179)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'b179' }));
    form = await id(`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,status) VALUES($1,$2,'Repair','OTHER',$3::jsonb,'published')`,
      [a.accountId, a.users.owner.userId, JSON.stringify({ version: 1, screens: [{ id: 'MAIN', title: 'T', button_label: 'Send', fields: [{ id: 'what', type: 'short_text', label: 'What broke' }] }] })]);
    team = await id("INSERT INTO teams(account_id,name) VALUES($1,'Service 179')", [a.accountId]);
  }, 120_000);
  beforeEach(() => { vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true'); vi.stubEnv('FLOW_TICKET_STEP_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  const person = async (tenant = a): Promise<Person> => {
    const contact = await id('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [tenant.accountId, tenant.users.owner.userId, 'Asha', `+9177${seed.slice(-5)}${String(++n).padStart(3, '0')}`]);
    return { contact, chat: await id("INSERT INTO conversations(account_id,user_id,contact_id,channel) VALUES($1,$2,$3,'whatsapp')", [tenant.accountId, tenant.users.owner.userId, contact]) };
  };
  /** A run that waits at the action; an 'event' run, so a chat may have several. */
  const newRun = async (p: Person, vars: Record<string, unknown> = {}): Promise<Run> => {
    const flow = await id("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Repairs','manual')", [a.accountId, a.users.owner.userId]);
    return (await q<Run>(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,vars,run_kind)
      VALUES($1,$2,$3,$4,$5,'active','act',$6::jsonb,'event') RETURNING *`, [a.accountId, flow, a.users.owner.userId, p.contact, p.chat, JSON.stringify(vars)]))[0];
  };
  const sendForm = (p: Person, run: string | null = null) => withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => createFormSession(tx,
    { accountId: a.accountId, formId: form, contactId: p.contact, conversationId: p.chat, flowRunId: run, nodeKey: 'ask', ttlHours: 24 }), getWorkerPrisma());
  /** The customer submits; returns the chat message, and the response the form.submitted event names. */
  const submit = async (p: Person, flowToken: string, what = 'The lamp', wamid = `wamid.${randomUUID()}`) => {
    const { messageId } = await ingestInboundMessage({ accountId: a.accountId, userId: a.users.owner.userId, contactId: p.contact, conversationId: p.chat, metaMessageId: wamid,
      contentType: 'interactive', contentText: '[Form]', mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(),
      wasContactCreated: false, wasConversationCreated: false, formReply: { flowToken, answers: { what } } });
    const [{ id: response }] = await q<{ id: string }>('SELECT id::text FROM whatsapp_form_responses WHERE account_id=$1 AND message_id=$2', [a.accountId, wamid]);
    return { messageId, response, wamid };
  };
  const act = async (run: Run, actions: FlowAction[] = [TICKET], nodeKey = 'act') => {
    const scope = { accountId: a.accountId, role: 'owner' as const };
    const result = await withJobScope(scope, () => runActions({ db: databaseAdmin(scope), run: { ...run, vars: { ...run.vars } }, nodeKey, channel: 'whatsapp', flowName: '', interpolate: async (t) => t }, actions));
    return result.skipped.map((s) => s.reason);
  };
  const ticketsOf = (p: Person) => q('SELECT * FROM tickets WHERE contact_id=$1 ORDER BY number', [p.contact]);
  const get = async (user: FixtureUser, ticket: unknown) => {
    const { GET } = await import('@/app/api/tickets/[id]/route');
    const response = await callRoute(GET, await signedRequest(user, 'GET', `/api/tickets/${ticket}`), { id: String(ticket) });
    return { status: response.status, body: await response.json() };
  };

  it('opens one ticket for a form the run sent, linked to its chat message, with the answers only in the chat', async () => {
    const p = await person(), run = await newRun(p);
    const { flowToken } = await sendForm(p, run.id);
    const sent = await submit(p, flowToken);
    expect(await act(run, [{ ...TICKET, team_id: team }])).toEqual([]);
    const [ticket, ...more] = await ticketsOf(p);
    expect(more).toEqual([]);
    expect(ticket).toMatchObject({ account_id: a.accountId, subject: 'Repair request', priority: 'high', status: 'open', team_id: team, conversation_id: p.chat, message_id: sent.messageId, created_by: null, description: null });
    expect(JSON.stringify(ticket)).not.toContain('lamp');
    expect(await q('SELECT kind, actor_id FROM ticket_events WHERE ticket_id=$1', [ticket.id])).toEqual([{ kind: 'created', actor_id: null }]);
    const jobs = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='tickets.event' AND payload->>'ticketId'=$2", [a.accountId, ticket.id]);
    expect(jobs).toHaveLength(1);
    await expect(withJobScope({ accountId: a.accountId, role: 'owner' }, () => handleTicketEventJob(a.accountId, jobs[0].payload))).resolves.toBeUndefined();
    expect((await get(a.users.owner, ticket.id)).body.form_answers.text).toContain('What broke: The lamp');
  });

  it('opens no second one: a repeat from Meta, a retry, a second submission, another flow on the same form, a second action', async () => {
    const p = await person(), run = await newRun(p);
    const { flowToken } = await sendForm(p, run.id);
    const sent = await submit(p, flowToken);
    await submit(p, flowToken, 'The lamp', sent.wamid);
    expect(await act(run, [TICKET, { ...TICKET, subject: 'Again' }])).toEqual(['ticket_exists']);
    expect(await act(run)).toEqual(['ticket_exists']);
    expect(await act(await newRun(p, { event_response_id: sent.response }))).toEqual(['ticket_exists']);
    const second = await submit(p, flowToken, 'The chair');
    expect(second.response).not.toBe(sent.response);
    expect(await act(await newRun(p, { event_response_id: second.response }))).toEqual(['ticket_exists']);
    expect((await ticketsOf(p)).map((t) => t.message_id)).toEqual([sent.messageId]);
  });

  it('opens one for four runs at the same moment, without a gap in the numbers', async () => {
    const p = await person();
    const { response } = await submit(p, (await sendForm(p)).flowToken);
    const runs = await Promise.all([1, 2, 3, 4].map(() => newRun(p, { event_response_id: response })));
    const [{ next }] = await q<{ next: number }>('SELECT COALESCE((SELECT next_number FROM ticket_counters WHERE account_id=$1), 1) AS next', [a.accountId]);
    expect((await Promise.all(runs.map((run) => act(run)))).flat()).toEqual(['ticket_exists', 'ticket_exists', 'ticket_exists']);
    expect((await ticketsOf(p)).map((t) => t.number)).toEqual([next]);
    expect(await q('SELECT next_number FROM ticket_counters WHERE account_id=$1', [a.accountId])).toEqual([{ next_number: next + 1 }]);
  });

  it('two forms sent separately give two tickets, in one run and by the trigger', async () => {
    const p = await person(), run = await newRun(p);
    const first = await submit(p, (await sendForm(p, run.id)).flowToken);
    expect(await act(run)).toEqual([]);
    const other = await submit(p, (await sendForm(p, run.id)).flowToken);
    expect(await act(run, [TICKET], 'act2')).toEqual([]);
    const third = await submit(p, (await sendForm(p)).flowToken);
    expect(await act(await newRun(p, { event_response_id: third.response }))).toEqual([]);
    expect((await ticketsOf(p)).map((t) => t.message_id)).toEqual([first.messageId, other.messageId, third.messageId]);
  });

  it('without a form: one for each run and action', async () => {
    const p = await person(), run = await newRun(p);
    expect(await act(run, [TICKET, { ...TICKET, subject: 'Second action' }])).toEqual([]);
    expect(await act(run, [TICKET, { ...TICKET, subject: 'Second action' }])).toEqual(['ticket_exists', 'ticket_exists']);
    expect(await act(await newRun(p))).toEqual([]);
    const tickets = await ticketsOf(p);
    expect(tickets).toHaveLength(3);
    expect(tickets[0]).toMatchObject({ message_id: null, conversation_id: p.chat });
    expect((await get(a.users.owner, tickets[0].id)).body).not.toHaveProperty('form_answers');
  });

  it('never uses the form of another customer or workspace', async () => {
    const p = await person(), stranger = await person(), foreign = await person(b);
    const theirs = await submit(stranger, (await sendForm(stranger)).flowToken);
    const inB = await id("INSERT INTO whatsapp_form_responses(account_id,contact_id,conversation_id,message_id,response) VALUES($1,$2,$3,$4,'{}')", [b.accountId, foreign.contact, foreign.chat, `wamid.${randomUUID()}`]);
    for (const event_response_id of [theirs.response, inB, 'not an id', "x' OR 1=1"]) expect(await act(await newRun(p, { event_response_id }))).toEqual([]);
    expect((await ticketsOf(p)).map((t) => [t.message_id, String(t.source_key).slice(0, 4)])).toEqual(Array(4).fill([null, 'run:']));
    expect(await ticketsOf(stranger)).toEqual([]);
    expect(await q('SELECT 1 FROM tickets WHERE account_id=$1', [b.accountId])).toEqual([]);
  });

  it('skips, and the run goes on: a switch off, no chat, a run that ended, settings publishing refuses; a deleted team is left out', async () => {
    const p = await person();
    for (const name of ['FLOW_TICKET_STEP_ENABLED', 'CUSTOMER_TICKETS_ENABLED']) {
      vi.stubEnv(name, '1');
      expect(await act(await newRun(p)), name).toEqual(['ticket_off']);
      vi.stubEnv(name, 'true');
    }
    const lost = await newRun(p), ended = await newRun(p);
    await q('UPDATE flow_runs SET conversation_id=NULL WHERE id=$1', [lost.id]);
    expect(await act(lost)).toEqual(['ticket_no_chat']);
    await q("UPDATE flow_runs SET status='cancelled', ended_at=now() WHERE id=$1", [ended.id]);
    expect(await act(ended)).toEqual(['run_ended']);
    expect(await act(await newRun(p), [{ ...TICKET, subject: 'About {{vars.what}}' }])).toEqual(['ticket_invalid']);
    expect(await ticketsOf(p)).toEqual([]);
    expect(await act(await newRun(p), [{ ...TICKET, team_id: randomUUID() }])).toEqual([]);
    expect(await ticketsOf(p)).toMatchObject([{ team_id: null }]);
  });

  it('a failure leaves neither ticket nor number, and the retry opens it', async () => {
    const p = await person(), run = await newRun(p);
    const state = () => q('SELECT next_number FROM ticket_counters WHERE account_id=$1', [a.accountId]);
    const before = await state();
    await expect(withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => {
      await createTicket(tx, a.accountId, null, { subject: 'x', conversation_id: p.chat }, `run:${run.id}:act:0`);
      throw new Error('connection lost');
    }, getWorkerPrisma())).rejects.toThrow('connection lost');
    expect([await ticketsOf(p), await state()]).toEqual([[], before]);
    expect(await act(run)).toEqual([]);
    expect(await ticketsOf(p)).toHaveLength(1);
  });

  it('shows the answers by the rules of the chat: not to a member who cannot see it, nor once the message is hidden, cleared or deleted', async () => {
    const p = await person(), agent = a.users.agent;
    const sent = await submit(p, (await sendForm(p)).flowToken);
    await act(await newRun(p, { event_response_id: sent.response }));
    const [{ id: ticket }] = await ticketsOf(p);
    const text = async (user: FixtureUser) => (await get(user, ticket)).body.form_answers?.text;
    expect(await text(agent)).toContain('The lamp');
    expect((await get(b.users.owner, ticket)).status).toBe(404);
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [a.accountId]);
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [p.chat, a.users.admin.userId]);
    const refused = await get(agent, ticket);
    expect([refused.status, JSON.stringify(refused.body).includes('lamp')]).toEqual([404, false]);
    await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    await q('UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE id=$1', [sent.messageId, a.users.owner.userId]);
    expect(await text(agent)).toBeNull();
    expect(await text(a.users.owner)).toContain('The lamp');
    await q('UPDATE messages SET hidden_at=NULL, hidden_by=NULL, deleted_by_customer_at=now() WHERE id=$1', [sent.messageId]);
    expect(await text(a.users.owner)).toBeNull();
    await q('DELETE FROM messages WHERE id=$1', [sent.messageId]);
    expect((await get(a.users.owner, ticket)).body).toMatchObject({ item: { message_id: null }, form_answers: { text: null } });
    // Gone from the chat, but still the same form: no second ticket.
    expect(await act(await newRun(p, { event_response_id: sent.response }))).toEqual(['ticket_exists']);
  });

  it('the key never reaches the browser, and the ticket goes with the erased customer', async () => {
    const p = await person();
    await act(await newRun(p));
    const [{ id: ticket, source_key }] = await ticketsOf(p);
    expect(JSON.stringify((await get(a.users.owner, ticket)).body)).not.toContain(String(source_key));
    expect(await runContactErasure(a.accountId, { contactId: p.contact })).toMatchObject({ tickets: 1 });
    expect(await ticketsOf(p)).toEqual([]);
  });

  it('the worker may add only a ticket with a key, in its own workspace, and set nothing but the granted columns', async () => {
    const p = await person();
    const as = (accountId: string): TenantContext => ({ accountId, role: 'owner' });
    const insert = (accountId: string, columns: string, values: string) => withTenant(as(accountId), (tx) => tx.$executeRawUnsafe(`INSERT INTO tickets(${columns}) VALUES(${values})`), getWorkerPrisma());
    await expect(insert(a.accountId, 'number,subject', "9001,'x'")).rejects.toThrow(/row-level security|42501/i);
    await expect(insert(a.accountId, 'number,subject,source_key,status', "9001,'x','run:x','closed'")).rejects.toThrow(/permission denied|42501/i);
    await expect(insert(a.accountId, 'account_id,number,subject,source_key', `'${b.accountId}',9001,'x','run:x'`)).rejects.toThrow(/permission denied|42501/i);
    await expect(insert(b.accountId, 'number,subject,source_key,conversation_id', `9001,'x','run:x','${p.chat}'`)).rejects.toThrow(/tickets_conversation_fkey/);
    await expect(q("INSERT INTO tickets(account_id,number,subject,source_key) VALUES($1,9001,'x','dup'),($1,9002,'x','dup')", [a.accountId])).rejects.toThrow(/tickets_source_key_idx/);
    for (const sql of ['UPDATE ticket_events SET kind=kind', 'DELETE FROM ticket_events', 'DELETE FROM ticket_counters', 'UPDATE tickets SET source_key=NULL', "UPDATE tickets SET subject='x'"])
      await expect(withTenant(as(a.accountId), (tx) => tx.$executeRawUnsafe(sql), getWorkerPrisma()), sql).rejects.toThrow(/permission denied|42501/i);
  });
});
