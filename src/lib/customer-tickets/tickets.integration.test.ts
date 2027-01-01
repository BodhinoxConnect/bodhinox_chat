// v2.2-d on PostgreSQL: customer tickets stay inside their workspace (code and composite keys) and inside the chats a member
// may see; numbers run per workspace without gaps or repeats; nobody rewrites a number, a link or the history; a merge moves
// tickets, a deleted chat keeps them for their own people, and a customer's erasure takes them. Runs against the disposable
// test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceChannels } from '@/lib/channels/workspace';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { createTicket, getTicket, listTickets, updateTicket } from './core';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), mateA = randomUUID(), outsiderA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, mateA, outsiderA, ownerB];
type Who = TenantContext & { userId: string };
const as = (userId: string, role: NonNullable<TenantContext['role']>, accountId: string = A): Who => ({ accountId, userId, role });
const boss = as(ownerA, 'owner'), admin = as(adminA, 'admin'), agent = as(agentA, 'agent'), mate = as(mateA, 'agent'), outsider = as(outsiderA, 'agent');
const bossB = as(ownerB, 'owner', B);
const seed = String(Date.now()).slice(-7);
const SECRET = 'Ticket text 4711';
const DENIED = /permission denied|42501/i;
let owner: pg.Client;
let phone = 0;
let teamA = '';

const one = async (sql: string, values: unknown[]) => (await owner.query(`${sql} RETURNING id`, values)).rows[0].id as string;
const contact = (account = A, user = ownerA) => one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4)',
  [account, user, `9197${seed}${String(phone++).padStart(2, '0')}`, 'Asha']);
async function chat(contactId: string, assignee: string | null = null, account = A, user = ownerA) {
  const id = await one("INSERT INTO conversations(account_id,user_id,contact_id,channel,assigned_agent_id) VALUES($1,$2,$3,'whatsapp',$4)", [account, user, contactId, assignee]);
  const messageId = await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hello')", [account, id]);
  return { id, messageId, contactId };
}
const newChat = async (assignee: string | null = null) => chat(await contact(), assignee);
const create = (who: Who, body: Record<string, unknown>) => withTenant(who, (tx) => createTicket(tx, who.accountId, who.userId, { subject: SECRET, ...body }));
const patch = (who: Who, id: string, body: Record<string, unknown>) => withTenant(who, (tx) => updateTicket(tx, who.accountId, who.userId, id, body));
const read = (who: Who, id: string) => withTenant(who, (tx) => getTicket(tx, who.accountId, id));
const sees = async (who: Who, id: string) => {
  const listed = (await withTenant(who, (tx) => listTickets(tx, who.accountId, { limit: 200 }))).some((t) => t.id === id);
  expect(await read(who, id).then(() => true, (e) => { expect(e).toMatchObject({ code: 'not_found' }); return false; })).toBe(listed);
  return listed;
};
const stored = async (id: string) => (await owner.query('SELECT * FROM tickets WHERE id=$1', [id])).rows[0];
const events = async (id: string) => (await owner.query('SELECT kind, from_value, to_value, actor_id FROM ticket_events WHERE ticket_id=$1 ORDER BY created_at, kind', [id])).rows;
const visibility = (value: 'all' | 'assigned_or_team') => owner.query('UPDATE workspace_inbox_settings SET agent_visibility=$2 WHERE account_id=$1', [A, value]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('customer tickets on PostgreSQL (v2.2-d)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Ticket test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tickets A',$2),($3,'Tickets B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'agent'),($7,$8,'owner')`,
      [A, ownerA, adminA, agentA, mateA, outsiderA, B, ownerB]);
    teamA = await one("INSERT INTO teams(account_id,name) VALUES($1,'Service')", [A]);
    await owner.query('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3),($1,$2,$4)', [A, teamA, agentA, mateA]);
    await owner.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
  });
  beforeEach(() => { vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  // First, while no ticket exists: the numbers are exact.
  it('numbers run from 1 in each workspace under 8 callers, and a failed create leaves no gap', async () => {
    const c = await newChat();
    const made = await Promise.all(Array.from({ length: 8 }, () => create(boss, { conversation_id: c.id })));
    expect(made.map((t) => t.number).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const inB = await chat(await contact(B, ownerB), null, B, ownerB);
    expect((await create(bossB, { conversation_id: inB.id })).number).toBe(1);
    await expect(create(boss, { conversation_id: c.id, assigned_to: ownerB })).rejects.toMatchObject({ field: 'assigned_to' });
    await expect(create(boss, { conversation_id: c.id, team_id: randomUUID() })).rejects.toMatchObject({ field: 'team_id' });
    expect((await create(boss, { conversation_id: c.id })).number).toBe(9);
  });

  it('never reads, changes or links across workspaces', async () => {
    const c = await newChat();
    const ticket = await create(agent, { message_id: c.messageId, assigned_to: agentA, team_id: teamA, priority: 'high', due_at: '2027-04-01T00:00:00Z' });
    expect(ticket).toMatchObject({ conversation_id: c.id, message_id: c.messageId, contact_id: c.contactId, status: 'open', created_by: agentA, team_id: teamA });
    expect(await sees(bossB, ticket.id)).toBe(false);
    for (const filter of [{ id: ticket.id }, { conversationId: c.id }, { contactId: c.contactId }])
      expect(await withTenant(bossB, (tx) => listTickets(tx, B, filter))).toEqual([]);
    await expect(patch(bossB, ticket.id, { subject: 'x' })).rejects.toMatchObject({ code: 'not_found' });
    const inB = await chat(await contact(B, ownerB), null, B, ownerB);
    const own = await create(bossB, { conversation_id: inB.id });
    for (const [body, field] of [[{ conversation_id: c.id }, 'conversation_id'], [{ message_id: c.messageId }, 'message_id'],
      [{ conversation_id: inB.id, assigned_to: agentA }, 'assigned_to'], [{ conversation_id: inB.id, team_id: teamA }, 'team_id']] as const)
      await expect(create(bossB, body), field).rejects.toMatchObject({ field });
    await expect(patch(bossB, own.id, { assigned_to: agentA })).rejects.toMatchObject({ field: 'assigned_to' });
    // The composite keys and the row policy refuse it even without the code's checks.
    for (const [column, value, key] of [['conversation_id', c.id, 'conversation'], ['contact_id', c.contactId, 'contact'], ['message_id', c.messageId, 'message'],
      ['assigned_to', agentA, 'assignee'], ['team_id', teamA, 'team']])
      await expect(withTenant(bossB, (tx) => tx.$executeRawUnsafe(`INSERT INTO tickets(number,subject,${column}) VALUES(999,'x',$1::uuid)`, value)), column)
        .rejects.toThrow(`tickets_${key}_fkey`);
    await expect(withTenant(bossB, (tx) => tx.$executeRaw`INSERT INTO ticket_events(ticket_id,kind) VALUES(${ticket.id}::uuid,'created')`)).rejects.toThrow(/foreign key|23503/i);
    await expect(withTenant(bossB, (tx) => tx.$executeRaw`INSERT INTO tickets(account_id,number,subject) VALUES(${A}::uuid,999,'x')`)).rejects.toThrow(/row-level security|42501/i);
  });

  it('a message brings its chat; a pair that does not match is refused', async () => {
    const first = await newChat(), second = await newChat();
    await expect(create(boss, { message_id: first.messageId, conversation_id: second.id })).rejects.toMatchObject({ field: 'message_id' });
    await expect(create(boss, {})).rejects.toMatchObject({ field: 'conversation_id' });
  });

  it('a ticket is seen, changed and opened only by members who can see its chat', async () => {
    const c = await newChat(agentA);
    // The assignee of the ticket gets no exception while the chat exists.
    const ticket = await create(agent, { conversation_id: c.id, assigned_to: outsiderA });
    for (const who of [agent, mate, admin, boss]) expect(await sees(who, ticket.id)).toBe(true);
    expect(await sees(outsider, ticket.id)).toBe(false);
    await expect(patch(outsider, ticket.id, { status: 'solved' })).rejects.toMatchObject({ code: 'not_found' });
    // Refused exactly like a chat that does not exist.
    for (const id of [c.id, randomUUID()]) await expect(create(outsider, { conversation_id: id })).rejects.toMatchObject({ field: 'conversation_id' });
    for (const id of [c.messageId, randomUUID()]) await expect(create(outsider, { message_id: id })).rejects.toMatchObject({ field: 'message_id' });
    expect((await patch(mate, ticket.id, { priority: 'urgent' })).priority).toBe('urgent');
    await owner.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.id, outsiderA]);
    expect(await sees(outsider, ticket.id)).toBe(true);
    for (const who of [agent, mate]) expect(await sees(who, ticket.id)).toBe(false);
    await visibility('all');
    try {
      for (const who of [agent, mate, outsider, as(agentA, 'viewer')]) expect(await sees(who, ticket.id)).toBe(true);
    } finally {
      await visibility('assigned_or_team');
    }
  });

  it('the database itself refuses a viewer\'s write, a new number or link, a delete and any rewrite of the history', async () => {
    const c = await newChat();
    const ticket = await create(agent, { conversation_id: c.id });
    const viewer = as(agentA, 'viewer');
    await expect(create(viewer, { conversation_id: c.id })).rejects.toThrow(/row-level security|42501/i);
    expect(await withTenant(viewer, (tx) => tx.$executeRaw`UPDATE tickets SET subject='x' WHERE id=${ticket.id}::uuid`)).toBe(0);
    for (const column of ['number', 'contact_id', 'conversation_id', 'message_id', 'created_by', 'account_id'])
      await expect(withTenant(boss, (tx) => tx.$executeRawUnsafe(`UPDATE tickets SET ${column}=NULL WHERE id=$1::uuid`, ticket.id)), column).rejects.toThrow(DENIED);
    await expect(withTenant(boss, (tx) => tx.$executeRaw`DELETE FROM tickets WHERE id=${ticket.id}::uuid`)).rejects.toThrow(DENIED);
    await expect(withTenant(boss, (tx) => tx.$executeRaw`UPDATE ticket_events SET to_value='x' WHERE ticket_id=${ticket.id}::uuid`)).rejects.toThrow(DENIED);
    await expect(withTenant(boss, (tx) => tx.$executeRaw`DELETE FROM ticket_events WHERE ticket_id=${ticket.id}::uuid`)).rejects.toThrow(DENIED);
    const worker = getWorkerPrisma();
    await expect(withTenant({ accountId: A }, (tx) => tx.$executeRaw`INSERT INTO tickets(number,subject) VALUES(999,'x')`, worker)).rejects.toThrow(/row-level security|42501/i); // backlog 179: only with a source_key
    await expect(withTenant({ accountId: A }, (tx) => tx.$executeRaw`UPDATE tickets SET subject='x' WHERE id=${ticket.id}::uuid`, worker)).rejects.toThrow(DENIED);
    // v2.2-e: the worker stamps the due marks, and only those.
    expect(await withTenant({ accountId: A }, (tx) => tx.$executeRaw`UPDATE tickets SET due_alert_sent_at=now(), overdue_marked_at=now() WHERE id=${ticket.id}::uuid`, worker)).toBe(1);
    expect((await stored(ticket.id)).subject).toBe(SECRET);
  });

  it('keeps a history without any text, and a closed ticket never changes again', async () => {
    const c = await newChat();
    const { id } = await create(agent, { conversation_id: c.id, description: 'their story' });
    expect(await events(id)).toEqual([{ kind: 'created', from_value: null, to_value: null, actor_id: agentA }]);
    await patch(mate, id, { status: 'pending', priority: 'high', assigned_to: mateA });
    expect((await events(id)).slice(1)).toEqual([
      { kind: 'assignee', from_value: null, to_value: mateA, actor_id: mateA },
      { kind: 'priority', from_value: 'normal', to_value: 'high', actor_id: mateA },
      { kind: 'status', from_value: 'open', to_value: 'pending', actor_id: mateA },
    ]);
    const before = await stored(id);
    await patch(mate, id, { status: 'pending', priority: 'high', assigned_to: mateA, subject: SECRET });
    expect(await stored(id)).toEqual(before);
    expect(await events(id)).toHaveLength(4);
    await patch(agent, id, { subject: 'Other text', description: null, due_at: '2027-04-01T00:00:00Z', team_id: teamA });
    const all = await events(id);
    expect(all).toHaveLength(8);
    expect(all).toContainEqual({ kind: 'subject', from_value: null, to_value: null, actor_id: agentA });
    expect(all).toContainEqual({ kind: 'due', from_value: null, to_value: '2027-04-01T00:00:00.000Z', actor_id: agentA });
    expect(JSON.stringify(all)).not.toMatch(/Ticket text|Other text|story/);
    expect((await patch(agent, id, { status: 'solved' })).solved_at).not.toBeNull();
    expect((await patch(agent, id, { status: 'open' }))).toMatchObject({ solved_at: null, closed_at: null });
    const solvedAt = (await patch(agent, id, { status: 'solved' })).solved_at;
    const closed = await patch(agent, id, { status: 'closed' });
    expect(closed.solved_at).toEqual(solvedAt);
    expect(closed.closed_at).not.toBeNull();
    for (const body of [{ status: 'open' }, { subject: 'x' }, {}]) await expect(patch(boss, id, body)).rejects.toMatchObject({ code: 'conflict', status: 409 });
    const { events: history } = await read(agent, id);
    expect(history[0].kind).toBe('created');
    expect(history.at(-1)).toMatchObject({ kind: 'status', from_value: 'solved', to_value: 'closed' });
  });

  it('a very long history keeps its newest changes, and one save lists its fields in a fixed order', async () => {
    const { id } = await create(agent, { conversation_id: (await newChat()).id });
    await owner.query(`INSERT INTO ticket_events(account_id,ticket_id,kind,created_at)
      SELECT $1,$2,'subject',now() - interval '1 day' + n * interval '1 second' FROM generate_series(1,205) n`, [A, id]);
    await patch(agent, id, { status: 'closed', priority: 'high', assigned_to: agentA, team_id: teamA });
    const { events: history } = await read(agent, id);
    expect(history).toHaveLength(200);
    expect(history.slice(-5).map((e) => e.kind)).toEqual(['created', 'assignee', 'priority', 'status', 'team']);
    const times = history.map((e) => e.created_at.getTime());
    expect(times).toEqual([...times].sort((x, y) => x - y));
  });

  it('combining two contacts moves their tickets, also to the combined chat', async () => {
    const keep = await contact(), merged = await contact();
    await owner.query("UPDATE contacts SET phone='' WHERE id=$1", [merged]);
    const number = await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'enc','connected')", [A, ownerA, `pn-${seed}-k`]);
    const kept = await chat(keep), gone = await chat(merged);
    await owner.query('UPDATE conversations SET whatsapp_config_id=$2 WHERE id=ANY($1::uuid[])', [[kept.id, gone.id], number]);
    const ticket = await create(boss, { message_id: gone.messageId });
    const history = await events(ticket.id);
    await mergeContacts({ accountId: A, userId: ownerA, role: 'owner' }, keep, merged);
    expect(await stored(ticket.id)).toMatchObject({ number: ticket.number, contact_id: keep, conversation_id: kept.id, message_id: gone.messageId });
    expect(await events(ticket.id)).toEqual(history);
  });

  it('a deleted chat keeps its ticket for the assignee, the creator, owners and admins only', async () => {
    const c = await newChat(agentA);
    const ticket = await create(agent, { message_id: c.messageId, assigned_to: mateA });
    await owner.query('DELETE FROM conversations WHERE id=$1', [c.id]);
    expect(await stored(ticket.id)).toMatchObject({ number: ticket.number, subject: SECRET, conversation_id: null, message_id: null, contact_id: c.contactId });
    expect(await events(ticket.id)).toHaveLength(1);
    for (const who of [agent, mate, admin, boss]) expect(await sees(who, ticket.id)).toBe(true);
    for (const who of [outsider, as(outsiderA, 'viewer')]) expect(await sees(who, ticket.id)).toBe(false);
    await expect(patch(outsider, ticket.id, { status: 'solved' })).rejects.toMatchObject({ code: 'not_found' });
    expect((await patch(mate, ticket.id, { status: 'solved' })).status).toBe('solved');
  });

  it('deleting the message, the contact, the member or the team clears only that link', async () => {
    const c = await newChat();
    const leaver = randomUUID();
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Leaver','test-only-hash')", [leaver, `${leaver}@example.invalid`]);
    users.push(leaver);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, leaver]);
    const team = await one("INSERT INTO teams(account_id,name) VALUES($1,'Short-lived')", [A]);
    const { id } = await create(boss, { message_id: c.messageId, assigned_to: leaver, team_id: team });
    await owner.query('DELETE FROM messages WHERE id=$1', [c.messageId]);
    expect(await stored(id)).toMatchObject({ message_id: null, conversation_id: c.id, assigned_to: leaver, team_id: team });
    await owner.query('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A, leaver]);
    expect(await stored(id)).toMatchObject({ assigned_to: null, team_id: team });
    await owner.query('DELETE FROM teams WHERE id=$1', [team]);
    expect(await stored(id)).toMatchObject({ team_id: null, contact_id: c.contactId });
    await owner.query('DELETE FROM contacts WHERE id=$1', [c.contactId]);
    expect(await stored(id)).toMatchObject({ contact_id: null, conversation_id: null, subject: SECRET, account_id: A });
  });

  it('erasing a contact deletes its tickets and their history, also with the switch off, and nothing else', async () => {
    const c = await newChat(), other = await newChat();
    const onChat = await create(boss, { conversation_id: c.id }), onMessage = await create(boss, { message_id: c.messageId });
    const kept = await create(boss, { conversation_id: other.id });
    const next = async () => (await owner.query('SELECT next_number FROM ticket_counters WHERE account_id=$1', [A])).rows[0].next_number;
    const inB = async () => (await owner.query('SELECT count(*)::int AS n FROM tickets WHERE account_id=$1', [B])).rows[0].n;
    const [number, countB] = [await next(), await inB()];
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
    expect(await runContactErasure(A, { contactId: c.contactId })).toMatchObject({ tickets: 2 });
    for (const gone of [onChat, onMessage]) {
      expect(await stored(gone.id)).toBeUndefined();
      expect(await events(gone.id)).toEqual([]);
    }
    expect((await stored(kept.id)).subject).toBe(SECRET);
    expect(await inB()).toBe(countB);
    expect(await next()).toBe(number);
  });

  it('with the switch off the routes answer 404, nothing is written and the browser is told nothing', async () => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
    const [list, item] = [await import('@/app/api/tickets/route'), await import('@/app/api/tickets/[id]/route')];
    const counts = async () => (await owner.query(`SELECT (SELECT count(*) FROM tickets) AS tickets, (SELECT count(*) FROM ticket_events) AS events,
      (SELECT sum(next_number) FROM ticket_counters) AS numbers`)).rows[0];
    const before = await counts();
    const c = await newChat();
    const request = (method: string) => new Request('http://localhost/api/tickets', { method, ...(method === 'GET' ? {} : { body: JSON.stringify({ subject: 'x', conversation_id: c.id }) }) });
    const context = { params: Promise.resolve({ id: randomUUID() }) };
    for (const res of [await list.GET(request('GET')), await list.POST(request('POST')), await item.GET(request('GET'), context), await item.PATCH(request('PATCH'), context)])
      expect(res.status).toBe(404);
    expect(await counts()).toEqual(before);
    expect(await withTenant(boss, (tx) => getWorkspaceChannels(tx, A))).not.toHaveProperty('tickets');
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    expect(await withTenant(boss, (tx) => getWorkspaceChannels(tx, A))).toMatchObject({ tickets: true });
  });

  it('every constraint is validated and refuses other words', async () => {
    expect((await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=ANY(ARRAY['tickets','ticket_events','ticket_counters']::regclass[]) AND NOT convalidated")).rows).toEqual([]);
    for (const [column, value] of [['status', 'done'], ['priority', 'huge'], ['subject', '  '], ['description', '']])
      await expect(withTenant(boss, (tx) => tx.$executeRawUnsafe(`INSERT INTO tickets(number,${column === 'subject' ? '' : 'subject,'}${column})
        VALUES(999,${column === 'subject' ? '' : "'x',"}$1)`, value)), column).rejects.toThrow(/check constraint|23514/i);
  });
});
