// v1.3-h on PostgreSQL: tasks on deals, chats and messages stay inside their workspace (code and composite keys) and
// inside the chats a member may see, on the new and the old routes' functions; links clear with their record; a due
// reminder is notified once under two workers, to a member who can see the task, with fixed text only; a customer's erasure takes
// the tasks about them, their chats and their deals. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask, listTasks, updateTask } from '@/lib/appointments/tasks';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { mergeContacts } from '@/lib/contacts/merge';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { createLeadTask, listLeadTasks, updateLeadTask } from './core';
import { runTaskReminders, scheduleTaskReminders, TASK_REMINDERS_JOB } from './reminders';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), mateA = randomUUID(), outsiderA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, mateA, outsiderA, ownerB];
const as = (userId: string, role: NonNullable<TenantContext['role']>, accountId: string = A) => ({ accountId, userId, role });
const seed = String(Date.now()).slice(-8);
const SECRET = `zq${seed}-secret-title`;
let owner: pg.Client;
let phone = 0;
const ids = { contactA: '', contactB: '', dealA: '', dealB: '' };

const one = async (sql: string, values: unknown[]) => (await owner.query(`${sql} RETURNING id`, values)).rows[0].id as string;
const contact = (account: string, user: string) => one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4)',
  [account, user, `9196${seed}${String(phone++).padStart(2, '0')}`, 'Asha']);
async function chat(account: string, user: string, contactId: string, assignee: string | null = null) {
  const id = await one("INSERT INTO conversations(account_id,user_id,contact_id,channel,assigned_agent_id) VALUES($1,$2,$3,'whatsapp',$4)", [account, user, contactId, assignee]);
  const messageId = await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hello')", [account, id]);
  return { id, messageId };
}
const create = (who: ReturnType<typeof as>, body: Record<string, unknown>) =>
  withTenant(who, (tx) => createLeadTask(tx, who.accountId, who.userId, { title: SECRET, ...body }));
const patch = (who: ReturnType<typeof as>, id: string, body: Record<string, unknown>) =>
  withTenant(who, (tx) => updateLeadTask(tx, who.accountId, id, body));
const listed = async (who: ReturnType<typeof as>, id: string) => ({
  lead: (await withTenant(who, (tx) => listLeadTasks(tx, who.accountId, { id }))).length,
  old: (await withTenant(who, (tx) => listTasks(tx, who.accountId, { limit: 200 }))).filter((t) => t.id === id).length,
});
const stored = async (id: string) => (await owner.query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
const notices = async (taskId: string) => (await owner.query(
  `SELECT user_id::text, type, title, body, link, conversation_id, contact_id FROM notifications WHERE link=$1`, [`/tasks?task=${taskId}`])).rows;
const ago = (ms = 60_000) => new Date(Date.now() - ms).toISOString();

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('tasks on leads on PostgreSQL (v1.3-h)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Task test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tasks A',$2),($3,'Tasks B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'agent'),($7,$8,'owner')`,
      [A, ownerA, adminA, agentA, mateA, outsiderA, B, ownerB]);
    const team = await one("INSERT INTO teams(account_id,name) VALUES($1,'Sales')", [A]);
    await owner.query('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3),($1,$2,$4)', [A, team, agentA, mateA]);
    await owner.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
    for (const [key, account, user] of [['A', A, ownerA], ['B', B, ownerB]] as const) {
      const contactId = await contact(account, user);
      const pipeline = await one("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Sales')", [account, user]);
      const stage = await one("INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1,$2,'Lead',0)", [account, pipeline]);
      ids[`contact${key}`] = contactId;
      ids[`deal${key}`] = await one("INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title) VALUES($1,$2,$3,$4,$5,'Villa')",
        [account, user, pipeline, stage, contactId]);
    }
  });
  beforeEach(() => { vi.stubEnv('TASKS_ON_LEADS_ENABLED', 'true'); });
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

  it('never reads, changes or links across workspaces', async () => {
    const chatA = await chat(A, ownerA, await contact(A, ownerA));
    const task = await create(as(agentA, 'agent'), { deal_id: ids.dealA });
    expect(task).toMatchObject({ kind: 'manual', deal_id: ids.dealA, contact_id: ids.contactA, created_by: agentA });
    const b = as(ownerB, 'owner', B);
    expect(await listed(b, task.id)).toEqual({ lead: 0, old: 0 });
    await expect(patch(b, task.id, { title: 'x' })).rejects.toMatchObject({ code: 'not_found' });
    for (const [field, value] of [['deal_id', ids.dealA], ['contact_id', ids.contactA], ['conversation_id', chatA.id], ['message_id', chatA.messageId], ['assigned_to', agentA]])
      await expect(create(b, { [field]: value }), field).rejects.toMatchObject({ field });
    expect((await owner.query('SELECT count(*)::int AS n FROM tasks WHERE account_id=$1', [B])).rows[0].n).toBe(0);
    // The composite keys refuse it even without the code's check.
    for (const [column, value] of [['deal_id', ids.dealA], ['conversation_id', chatA.id], ['message_id', chatA.messageId]])
      await expect(withTenant(b, (tx) => tx.$executeRawUnsafe(`INSERT INTO tasks(kind,title,about_chat,${column}) VALUES('manual','x',true,$1::uuid)`, value)), column)
        .rejects.toThrow(`tasks_${column.slice(0, -3)}_fkey`);
  });

  it('shows a task on a chat only to members who can see that chat', async () => {
    const person = await contact(A, ownerA);
    const c = await chat(A, ownerA, person, agentA);
    const task = await create(as(agentA, 'agent'), { conversation_id: c.id });
    expect(task.contact_id).toBe(person);
    for (const who of [as(agentA, 'agent'), as(mateA, 'agent'), as(adminA, 'admin'), as(ownerA, 'owner')])
      expect(await listed(who, task.id)).toEqual({ lead: 1, old: 1 });
    const outsider = as(outsiderA, 'agent');
    expect(await listed(outsider, task.id)).toEqual({ lead: 0, old: 0 });
    await expect(patch(outsider, task.id, { status: 'done' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(withTenant(outsider, (tx) => updateTask(tx, A, task.id, { status: 'done' }))).rejects.toMatchObject({ code: 'not_found' });
    // Refused exactly like a chat that does not exist.
    for (const id of [c.id, randomUUID()]) await expect(create(outsider, { conversation_id: id })).rejects.toMatchObject({ field: 'conversation_id' });
    for (const id of [c.messageId, randomUUID()]) await expect(create(outsider, { message_id: id })).rejects.toMatchObject({ field: 'message_id' });
    expect((await patch(as(adminA, 'admin'), task.id, { status: 'done' })).status).toBe('done');
  });

  it('once the chat is deleted, shows its task only to the assignee, the creator, owners and admins', async () => {
    const c = await chat(A, ownerA, await contact(A, ownerA), agentA);
    const task = await create(as(agentA, 'agent'), { message_id: c.messageId, note: 'private', assigned_to: mateA });
    const plain = await create(as(agentA, 'agent'), { contact_id: ids.contactA });
    await owner.query('DELETE FROM conversations WHERE id=$1', [c.id]);
    expect(await stored(task.id)).toMatchObject({ conversation_id: null, message_id: null, about_chat: true });
    const outsider = as(outsiderA, 'agent');
    for (const who of [outsider, as(outsiderA, 'viewer')]) expect(await listed(who, task.id)).toEqual({ lead: 0, old: 0 });
    expect(await withTenant(outsider, (tx) => listLeadTasks(tx, A, { contactId: task.contact_id! }))).toEqual([]);
    await expect(patch(outsider, task.id, { status: 'done' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(withTenant(outsider, (tx) => updateTask(tx, A, task.id, { status: 'done' }))).rejects.toMatchObject({ code: 'not_found' });
    for (const who of [as(agentA, 'agent'), as(mateA, 'agent'), as(adminA, 'admin'), as(ownerA, 'owner')]) {
      expect(await listed(who, task.id)).toEqual({ lead: 1, old: 1 });
      expect((await patch(who, task.id, { note: who.userId })).note).toBe(who.userId);
    }
    // A task that was never about a chat stays open to everyone, and nobody can store a chat without the mark.
    expect(await listed(outsider, plain.id)).toEqual({ lead: 1, old: 1 });
    const open = await chat(A, ownerA, await contact(A, ownerA));
    await expect(withTenant(outsider, (tx) => tx.$executeRaw`INSERT INTO tasks(kind,title,conversation_id) VALUES('manual','x',${open.id}::uuid)`))
      .rejects.toThrow(/tasks_about_chat_check|23514/);
  });

  it('a message brings its chat; a pair that does not match is refused', async () => {
    const person = await contact(A, ownerA);
    const first = await chat(A, ownerA, person), second = await chat(A, ownerA, await contact(A, ownerA));
    const task = await create(as(ownerA, 'owner'), { message_id: first.messageId });
    expect(task).toMatchObject({ message_id: first.messageId, conversation_id: first.id, contact_id: person });
    await expect(create(as(ownerA, 'owner'), { message_id: first.messageId, conversation_id: second.id })).rejects.toMatchObject({ field: 'message_id' });
    await expect(create(as(ownerA, 'owner'), { conversation_id: second.id, contact_id: ids.contactA })).rejects.toMatchObject({ field: 'contact_id' });
    for (const link of [{ contact_id: person }, { conversation_id: first.id }, { message_id: first.messageId }])
      await expect(create(as(ownerA, 'owner'), { ...link, deal_id: ids.dealA })).rejects.toMatchObject({ field: 'deal_id' });
    expect(await create(as(ownerA, 'owner'), { contact_id: ids.contactA.toUpperCase(), deal_id: ids.dealA })).toMatchObject({ contact_id: ids.contactA, deal_id: ids.dealA });
  });

  it('deleting the deal, the message or the chat clears only that link', async () => {
    const person = await contact(A, ownerA);
    const c = await chat(A, ownerA, person);
    const deal = await one('INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,title) SELECT account_id,user_id,pipeline_id,stage_id,$2 FROM deals WHERE id=$1', [ids.dealA, 'Temp']);
    const onMessage = await create(as(ownerA, 'owner'), { message_id: c.messageId, deal_id: deal });
    await owner.query('DELETE FROM deals WHERE id=$1', [deal]);
    expect(await stored(onMessage.id)).toMatchObject({ deal_id: null, message_id: c.messageId, conversation_id: c.id });
    await owner.query('DELETE FROM messages WHERE id=$1', [c.messageId]);
    expect(await stored(onMessage.id)).toMatchObject({ message_id: null, conversation_id: c.id, contact_id: person });
    await owner.query('DELETE FROM conversations WHERE id=$1', [c.id]);
    expect(await stored(onMessage.id)).toMatchObject({ conversation_id: null, contact_id: person, title: SECRET });
    // Both links at once, through the conversation's cascade.
    const d = await chat(A, ownerA, await contact(A, ownerA));
    const both = await create(as(ownerA, 'owner'), { message_id: d.messageId });
    await owner.query('DELETE FROM conversations WHERE id=$1', [d.id]);
    expect(await stored(both.id)).toMatchObject({ conversation_id: null, message_id: null });
  });

  it('a new reminder time reminds again; links cannot be changed; appointment tasks are not found here', async () => {
    const who = as(agentA, 'agent');
    const task = await create(who, { remind_at: ago(), note: '  call after lunch ' });
    expect(task.note).toBe('call after lunch');
    await owner.query('UPDATE tasks SET reminded_at=now() WHERE id=$1', [task.id]);
    expect((await patch(who, task.id, { title: 'Renamed', remind_at: task.remind_at!.toISOString() })).reminded_at).not.toBeNull();
    expect((await patch(who, task.id, { remind_at: ago(5_000), note: '' }))).toMatchObject({ reminded_at: null, note: null });
    expect((await patch(who, task.id, { deal_id: ids.dealA })).deal_id).toBeNull();
    for (const column of ['deal_id', 'conversation_id', 'message_id', 'about_chat'])
      await expect(withTenant(who, (tx) => tx.$executeRawUnsafe(`UPDATE tasks SET ${column}=NULL WHERE id=$1::uuid`, task.id)), column).rejects.toThrow(/permission denied|42501/i);
    // No appointment is needed to check the rule: this connection alone skips the key while it inserts the row.
    await owner.query("SET session_replication_role='replica'");
    const appointmentTask = await one("INSERT INTO tasks(account_id,kind,title,appointment_id) VALUES($1,'rebook','Rebook',$2)", [A, randomUUID()])
      .finally(() => owner.query("SET session_replication_role='origin'"));
    await expect(patch(who, appointmentTask, { status: 'done' })).rejects.toMatchObject({ code: 'not_found' });
    expect((await withTenant(who, (tx) => updateTask(tx, A, appointmentTask, { status: 'done' }))).status).toBe('done');
    await owner.query('DELETE FROM tasks WHERE id=$1', [appointmentTask]);
  });

  it('the appointment functions keep their row shape', async () => {
    const row = await withTenant(as(agentA, 'agent'), (tx) => createTask(tx, A, agentA, { title: 'Plain', contact_id: ids.contactA, note: 'ignored' }));
    const shape = ['appointment_id', 'assigned_to', 'contact_id', 'created_at', 'created_by', 'due_at', 'id', 'kind', 'status', 'title', 'updated_at'];
    expect(Object.keys(row).sort()).toEqual(shape);
    expect(Object.keys((await withTenant(as(agentA, 'agent'), (tx) => listTasks(tx, A)))[0]).sort()).toEqual([...shape, 'voice_call_id']);
  });

  it('lists mine: assigned to me, or unassigned and made by me', async () => {
    const mine = await create(as(adminA, 'admin'), { assigned_to: agentA }), own = await create(as(agentA, 'agent'), {});
    const given = await create(as(agentA, 'agent'), { assigned_to: mateA });
    const got = (await withTenant(as(agentA, 'agent'), (tx) => listLeadTasks(tx, A, { mine: agentA, limit: 200 }))).map((t) => t.id);
    expect(got).toEqual(expect.arrayContaining([mine.id, own.id]));
    expect(got).not.toContain(given.id);
  });

  describe('reminders', () => {
    const due = async () => (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM crm_due_task_reminder_accounts()`).map((r) => r.account_id);
    beforeEach(async () => { await owner.query("UPDATE tasks SET remind_at=NULL WHERE account_id=ANY($1::uuid[])", [[A, B]]); });

    it('lists only workspaces with an open, unsent, due reminder, and only for the worker', async () => {
      expect(await due()).not.toContain(A);
      const task = await create(as(agentA, 'agent'), { remind_at: new Date(Date.now() + 3_600_000).toISOString() });
      expect(await due()).not.toContain(A);
      await patch(as(agentA, 'agent'), task.id, { remind_at: ago() });
      expect(await due()).toContain(A);
      expect(await due()).not.toContain(B);
      expect(await scheduleTaskReminders(1_000_000)).toBeGreaterThanOrEqual(1);
      expect((await owner.query('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type=$2', [A, TASK_REMINDERS_JOB])).rows[0].n).toBe(1);
      await scheduleTaskReminders(1_000_001);
      expect((await owner.query('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type=$2', [A, TASK_REMINDERS_JOB])).rows[0].n).toBe(1);
      await patch(as(agentA, 'agent'), task.id, { status: 'cancelled' });
      expect(await due()).not.toContain(A);
      expect(await runTaskReminders(A)).toBe(0);
      await expect(withTenant(as(ownerA, 'owner'), (tx) => tx.$queryRaw`SELECT * FROM crm_due_task_reminder_accounts()`)).rejects.toThrow(/permission denied|42501/i);
    });

    it('two workers fire a reminder once, to the assignee, with fixed text and no ids of the chat', async () => {
      const c = await chat(A, ownerA, await contact(A, ownerA), agentA);
      const task = await create(as(agentA, 'agent'), { conversation_id: c.id, note: 'secret note', assigned_to: mateA, remind_at: ago() });
      const fired = await Promise.all([runTaskReminders(A), runTaskReminders(A)]);
      expect(fired[0] + fired[1]).toBe(1);
      expect(await notices(task.id)).toEqual([{ user_id: mateA, type: 'task_due', title: 'Task reminder', body: null,
        link: `/tasks?task=${task.id}`, conversation_id: null, contact_id: null }]);
      expect((await stored(task.id)).reminded_at).not.toBeNull();
      expect(await runTaskReminders(A)).toBe(0);
      // A new time reminds again.
      await patch(as(agentA, 'agent'), task.id, { remind_at: ago(1_000) });
      expect(await runTaskReminders(A)).toBe(1);
      expect(await notices(task.id)).toHaveLength(2);
      // So does moving it away and back to a time that already fired.
      const back = (await stored(task.id)).remind_at.toISOString();
      await patch(as(agentA, 'agent'), task.id, { remind_at: new Date(Date.now() + 3_600_000).toISOString() });
      await patch(as(agentA, 'agent'), task.id, { remind_at: back });
      expect(await runTaskReminders(A)).toBe(1);
      expect(await notices(task.id)).toHaveLength(3);
    });

    it('tells the first of assignee, creator, owners and admins who can see the task, once', async () => {
      const told = async (id: string) => (await notices(id)).map((n) => n.user_id).sort();
      const hidden = await chat(A, ownerA, await contact(A, ownerA), agentA);
      const own = await create(as(agentA, 'agent'), { remind_at: ago() });
      const unseen = await create(as(agentA, 'agent'), { conversation_id: hidden.id, note: 'secret note', assigned_to: outsiderA, remind_at: ago() });
      const neither = await one(`INSERT INTO tasks(account_id,kind,title,remind_at,conversation_id,about_chat,assigned_to,created_by)
        VALUES($1,'manual','x',now(),$2,true,$3,$3)`, [A, hidden.id, outsiderA]);
      // Made by someone who has left; nobody is assigned.
      const left = await one("INSERT INTO tasks(account_id,kind,title,remind_at,created_by) VALUES($1,'manual','x',now(),$2)", [A, randomUUID()]);
      const fired = await Promise.all([runTaskReminders(A), runTaskReminders(A)]);
      expect(fired[0] + fired[1]).toBe(4);
      expect(await told(own.id)).toEqual([agentA]);
      expect(await told(unseen.id)).toEqual([agentA]);
      for (const id of [neither, left]) expect(await told(id)).toEqual([ownerA, adminA].sort());
      for (const id of [unseen.id, neither]) for (const notice of await notices(id))
        expect(notice).toMatchObject({ title: 'Task reminder', body: null, conversation_id: null, contact_id: null });
      expect(await runTaskReminders(A)).toBe(0);
    });

    it('an assignee limited to other numbers is not told either', async () => {
      const c = await chat(A, ownerA, await contact(A, ownerA));
      await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, outsiderA]);
      try {
        const task = await create(as(mateA, 'agent'), { conversation_id: c.id, assigned_to: outsiderA, remind_at: ago() });
        expect(await runTaskReminders(A)).toBe(1);
        expect((await notices(task.id)).map((n) => n.user_id)).toEqual([mateA]);
      } finally {
        await owner.query('DELETE FROM member_channel_scopes WHERE account_id=$1', [A]);
      }
    });

    it('a failed notification leaves the reminder due', async () => {
      const task = await create(as(agentA, 'agent'), { remind_at: ago() });
      await owner.query(`ALTER TABLE notifications ADD CONSTRAINT v13h_fail CHECK (link <> '/tasks?task=${task.id}') NOT VALID`);
      try {
        await expect(runTaskReminders(A)).rejects.toThrow();
        expect((await stored(task.id)).reminded_at).toBeNull();
      } finally {
        await owner.query('ALTER TABLE notifications DROP CONSTRAINT v13h_fail');
      }
      expect(await runTaskReminders(A)).toBe(1);
    });

    it('does nothing while the switch is off', async () => {
      const task = await create(as(agentA, 'agent'), { remind_at: ago() });
      vi.stubEnv('TASKS_ON_LEADS_ENABLED', '');
      const query = vi.spyOn(getWorkerPrisma(), '$queryRaw');
      expect(await scheduleTaskReminders()).toBe(0);
      expect(await runTaskReminders(A)).toBe(0);
      expect(query).not.toHaveBeenCalled();
      query.mockRestore();
      expect((await stored(task.id)).reminded_at).toBeNull();
    });
  });

  it('combining two contacts keeps a task on the combined chat', async () => {
    const keep = await contact(A, ownerA), merged = await contact(A, ownerA);
    await owner.query("UPDATE contacts SET phone='' WHERE id=$1", [merged]);
    const config = await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'enc','connected')", [A, ownerA, `pn-${seed}-t`]);
    const kept = await chat(A, ownerA, keep), gone = await chat(A, ownerA, merged);
    await owner.query('UPDATE conversations SET whatsapp_config_id=$2 WHERE id=ANY($1::uuid[])', [[kept.id, gone.id], config]);
    const task = await create(as(ownerA, 'owner'), { message_id: gone.messageId });
    await mergeContacts(as(ownerA, 'owner'), keep, merged);
    expect(await stored(task.id)).toMatchObject({ contact_id: keep, conversation_id: kept.id, message_id: gone.messageId });
  });

  it('erasing a contact deletes the tasks about them, their chats and their deals; an appointment\'s task loses its note', async () => {
    const contactId = await contact(A, ownerA);
    const c = await chat(A, ownerA, contactId);
    const onChat = await create(as(ownerA, 'owner'), { conversation_id: c.id }), onContact = await create(as(ownerA, 'owner'), { contact_id: contactId, note: 'their story' });
    // The deal got its customer only after the task was made, so the task itself does not name the contact.
    const deal = await one('INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,title) SELECT account_id,user_id,pipeline_id,stage_id,$2 FROM deals WHERE id=$1', [ids.dealA, 'Plot']);
    const onDeal = await create(as(ownerA, 'owner'), { deal_id: deal });
    expect(onDeal.contact_id).toBeNull();
    await owner.query('UPDATE deals SET contact_id=$2 WHERE id=$1', [deal, contactId]);
    const place = await one("INSERT INTO appointment_locations(account_id,name,timezone) VALUES($1,'L','UTC')", [A]);
    const service = await one("INSERT INTO appointment_services(account_id,name,mode,duration_minutes) VALUES($1,'Haircut','offline',30)", [A]);
    const appointment = await one(`INSERT INTO appointments(account_id,contact_id,service_id,location_id,start_at,end_at,timezone,status,source,service_name,payment_status)
      VALUES($1,$2,$3,$4,now(),now() + interval '30 minutes','UTC','confirmed','staff','Haircut','none')`, [A, contactId, service, place]);
    const onAppointment = await one("INSERT INTO tasks(account_id,kind,title,note,contact_id,appointment_id) VALUES($1,'rebook','Haircut','their story',$2,$3)", [A, contactId, appointment]);
    const other = await create(as(ownerA, 'owner'), { contact_id: ids.contactA, note: 'kept' });
    expect(await runContactErasure(A, { contactId })).toMatchObject({ tasks: 3, taskNotes: 1 });
    for (const gone of [onChat, onContact, onDeal]) expect(await stored(gone.id)).toBeUndefined();
    expect(await stored(onAppointment)).toMatchObject({ title: 'Haircut', note: null, contact_id: null, appointment_id: appointment });
    expect((await stored(other.id)).note).toBe('kept');
  });

  it('the kind check allows every old kind and deal_closing, and every new constraint is validated', async () => {
    const tx = async (work: (t: TenantTransaction) => Promise<unknown>) => withTenant(as(ownerA, 'owner'), work);
    for (const kind of ['next_step', 'rebook', 'manual', 'meeting_sync', 'meeting_outcome', 'deal_closing', 'calendar_check'])
      await tx((t) => t.$executeRaw`INSERT INTO tasks(kind,title) VALUES(${kind},'kind')`);
    await expect(tx((t) => t.$executeRaw`INSERT INTO tasks(kind,title) VALUES('other','kind')`)).rejects.toThrow(/tasks_kind_check|23514/);
    await expect(tx((t) => t.$executeRaw`INSERT INTO tasks(kind,title,note) VALUES('manual','x','')`)).rejects.toThrow(/tasks_note_check|23514/);
    expect((await owner.query("SELECT conname FROM pg_constraint WHERE conrelid='tasks'::regclass AND NOT convalidated")).rows).toEqual([]);
    expect((await owner.query(`SELECT indexrelid::regclass::text AS name FROM pg_index WHERE indrelid='tasks'::regclass AND indisvalid
      AND indexrelid::regclass::text LIKE ANY(ARRAY['tasks_remind_due_idx','tasks_deal_idx','tasks_conversation_idx','tasks_message_idx'])`)).rows).toHaveLength(4);
  });
});
