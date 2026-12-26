// A03 (236) on a real PostgreSQL with the constrained roles: email and push for "a chat was assigned to you". The trigger, the
// job, bulk assignments, access, digest and at once, quiet hours, tenancy, and that nothing here can undo an assignment.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { disconnectDatabases, getAuthPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { BULK_CHUNK, bulkConversationAction } from '@/lib/inbox/bulk-actions';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { ASSIGNMENT_ALERT_JOB, runAssignmentAlert } from './assignment-alert';
import { sendNotificationDigest, type DigestMessage } from './digest';
import { sendInstantAlertEmails } from './instant-email';
import { saveNotificationPreferences } from './preferences';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const NAME = 'Asha Verma', PHONE = '919812345678';

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01] an assignment is told by email and push (A03 236, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture;
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser;
  let n = 0;
  let mails: DigestMessage[] = [];
  const send = async (message: DigestMessage) => { mails.push(message); };

  async function chat(fixture = a, assignee: string | null = null): Promise<string> {
    const user = fixture.users.owner.userId;
    const [{ id }] = await q<{ id: string }>(`WITH c AS (INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id)
      INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) SELECT $1,$2,c.id,$5,$6 FROM c RETURNING id::text AS id`,
      [fixture.accountId, user, `${PHONE}${++n}`, NAME, fixture.whatsappConfigId, assignee]);
    return id;
  }
  /** As a member in the app, or as the worker, which acts with the number owner's id. */
  const assign = (id: string, to: string | null, by: FixtureUser | 'system' = admin, fixture = a) =>
    withTenant(by === 'system' ? { accountId: fixture.accountId, userId: fixture.users.owner.userId, role: 'owner' } : by.context,
      (tx) => tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${to}::uuid WHERE account_id=${fixture.accountId}::uuid AND id=${id}::uuid`,
      by === 'system' ? getWorkerPrisma() : undefined);
  const choose = (user = agent, email = true, push = true) =>
    saveNotificationPreferences(user.context, [{ event: 'conversation_assigned', in_app: true, email, push }]);
  type JobRow = { payload: Record<string, unknown>; wait: number; key: string };
  const jobs = (accountId = a.accountId) => q<JobRow>(`SELECT payload, dedupe_key AS key, extract(epoch FROM run_at - created_at)::float AS wait FROM jobs
    WHERE tenant_id=$1 AND type=$2 ORDER BY created_at, dedupe_key`, [accountId, ASSIGNMENT_ALERT_JOB]);
  /** Runs every queued job, oldest first. */
  const run = async (accountId = a.accountId) => {
    const results = [];
    for (const job of await jobs(accountId)) results.push(await runAssignmentAlert(accountId, job.payload));
    return results;
  };
  const emails = (accountId = a.accountId) => q<{ user_id: string; title: string; body: string | null; link: string; instant: boolean }>(
    'SELECT user_id::text AS user_id, title, body, link, instant FROM notification_email_queue WHERE account_id=$1 ORDER BY created_at', [accountId]);
  const pushes = (accountId = a.accountId) => q<{ user_id: string; conversation_id: string | null; chat_count: number | null }>(
    'SELECT user_id::text AS user_id, conversation_id::text AS conversation_id, chat_count FROM notification_push_queue WHERE account_id=$1 ORDER BY created_at', [accountId]);
  const inApp = async () => (await q<{ user_id: string }>("SELECT user_id::text AS user_id FROM notifications WHERE account_id=$1 AND type='conversation_assigned'", [a.accountId])).map((r) => r.user_id);
  const nothingSent = async () => { expect(await emails()).toEqual([]); expect(await pushes()).toEqual([]); };
  const bulk = (ids: string[], to: string, by = admin) =>
    bulkConversationAction({ ...by.context, userId: by.userId }, { action: { type: 'assign', agentId: to }, target: { ids } });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'a03alert' });
    a = pair.a;
    ({ owner, admin, agent } = a.users);
  }, 120_000);
  beforeEach(async () => {
    mails = [];
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', '');
    vi.stubEnv('SMTP_URL', 'smtp://localhost:1');
    vi.stubEnv('AUTH_EMAIL_FROM', 'noreply@example.invalid');
    vi.stubEnv('APP_URL', 'https://app.example.invalid');
    const both = [pair.a.accountId, pair.b.accountId];
    for (const table of ['notification_email_queue', 'notification_push_queue', 'notifications', 'notification_preferences', 'member_preferences',
      'workspace_alert_settings', 'member_channel_scopes', 'conversations'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [both]);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [both]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('without a stored choice no job is queued; the in-app alert is as before', async () => {
    await assign(await chat(), agent.userId);
    // Any other choice does not count, nor does this one with both off.
    await saveNotificationPreferences(agent.context, [{ event: 'assigned_message', in_app: true, email: true, push: true }]);
    await choose(agent, false, false);
    await assign(await chat(), agent.userId, 'system');
    expect(await jobs()).toEqual([]);
    expect(await inApp()).toEqual([agent.userId, agent.userId]);
  });

  it('tells the member by email and push after 30 seconds, without a second in-app alert, a name or a number', async () => {
    await choose();
    const id = await chat();
    await assign(id, agent.userId);
    const [job] = await jobs();
    expect(job.wait).toBeCloseTo(30, 0);
    expect(job.payload).toEqual({ agentId: agent.userId, conversationIds: [id], at: expect.any(String) });
    expect(await run()).toEqual(['told']);
    expect(await emails()).toEqual([{ user_id: agent.userId, title: 'A chat was assigned to you', body: null, link: `/inbox?c=${id}`, instant: false }]);
    expect(await pushes()).toEqual([{ user_id: agent.userId, conversation_id: id, chat_count: null }]);
    expect(await inApp()).toEqual([agent.userId]);
    // The digest carries it, in one email to that member.
    expect(await sendNotificationDigest(a.accountId, { send })).toMatchObject({ sent: 1 });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: agent.email });
    expect(mails[0].text).toContain('A chat was assigned to you');
    for (const secret of [NAME, PHONE, 'Asha']) expect(JSON.stringify([mails, await jobs(), await emails()])).not.toContain(secret);
  });

  it('only the channel the member turned on, in their own language', async () => {
    await choose(agent, true, false);
    await q("INSERT INTO member_preferences(account_id,user_id,language) VALUES($1,$2,'es')", [a.accountId, agent.userId]);
    await assign(await chat(), agent.userId);
    await run();
    expect((await emails()).map((e) => e.title)).toEqual(['Se te ha asignado un chat']);
    expect(await pushes()).toEqual([]);
  });

  it("a member's own assignment sends nothing; one by the system always counts, also for the number's owner", async () => {
    await choose(admin);
    await choose(owner);
    await assign(await chat(), admin.userId, admin);
    await bulk([await chat(), await chat()], admin.userId);
    expect(await jobs()).toEqual([]);
    await assign(await chat(), owner.userId, 'system');
    // A chat that is new and already assigned (INSERT) counts too.
    await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id)
      SELECT account_id,user_id,id,${a.whatsappConfigId}::uuid,${admin.userId}::uuid FROM contacts WHERE account_id=${a.accountId}::uuid AND id=${a.contactId}::uuid`, getWorkerPrisma());
    expect(await run()).toEqual(['told', 'told']);
    expect((await emails()).map((e) => e.user_id)).toEqual([owner.userId, admin.userId]);
  });

  it('a quick reassignment tells only the last member, once', async () => {
    await choose();
    await choose(owner);
    const id = await chat();
    await assign(id, agent.userId);
    await assign(id, owner.userId);
    expect(await run()).toEqual(['stale', 'told']);
    expect((await emails()).map((e) => e.user_id)).toEqual([owner.userId]);
    // There and back: the first job sees the later assignment to the same member and leaves it to that one.
    const back = await chat();
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    await assign(back, agent.userId);
    await assign(back, owner.userId);
    await assign(back, agent.userId);
    expect(await run()).toEqual(['stale', 'stale', 'told']);
    expect((await emails()).map((e) => e.user_id)).toEqual([owner.userId, agent.userId]);
    // Given back and then taken by the member: their own action, so nothing.
    const taken = await chat();
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    await assign(taken, agent.userId);
    await assign(taken, null);
    await assign(taken, agent.userId, agent);
    expect(await run()).toEqual(['stale']);
    expect(await emails()).toHaveLength(2);
  });

  it('a repeated job, or two at once, sends once; a later assignment is told again', async () => {
    await choose();
    const id = await chat();
    await assign(id, agent.userId);
    const [job] = await jobs();
    await Promise.all([runAssignmentAlert(a.accountId, job.payload), runAssignmentAlert(a.accountId, job.payload)]);
    await runAssignmentAlert(a.accountId, job.payload);
    expect([await emails(), await pushes()].map((rows) => rows.length)).toEqual([1, 1]);
    await assign(id, null);
    await assign(id, agent.userId);
    await run();
    expect([await emails(), await pushes()].map((rows) => rows.length)).toEqual([2, 2]);
  });

  it('several chats at once give one alert with their number, also over several transactions', async () => {
    await choose();
    const ids = await Promise.all(Array.from({ length: 12 }, () => chat()));
    expect(await bulk(ids, agent.userId)).toMatchObject({ changed: 12 });
    expect(await jobs()).toHaveLength(1);
    expect(await run()).toEqual(['told']);
    expect(await run()).toEqual(['told']);
    expect(await emails()).toEqual([{ user_id: agent.userId, title: '12 chats were assigned to you', body: null, link: '/inbox', instant: false }]);
    expect(await pushes()).toEqual([{ user_id: agent.userId, conversation_id: null, chat_count: 12 }]);
    expect(await inApp()).toHaveLength(12);
    // One of two is taken away again within the 30 seconds: one chat is left, with its link.
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    const [kept, gone] = [await chat(), await chat()];
    await bulk([kept, gone], agent.userId);
    await assign(gone, null);
    expect(await run()).toEqual(['told']);
    expect((await emails())[1]).toMatchObject({ title: 'A chat was assigned to you', link: `/inbox?c=${kept}` });
    // One ticked chat goes the usual way.
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    await bulk([await chat()], agent.userId);
    expect((await jobs()).map((job) => job.payload.bulkId)).toEqual([undefined]);
  });

  it('a bulk action over more than one transaction is still one alert', async () => {
    await choose();
    await q(`WITH c AS (INSERT INTO contacts(account_id,user_id,phone) SELECT $1,$2,'9170'||g FROM generate_series(10000000,$4::int) g RETURNING id)
      INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) SELECT $1,$2,c.id,$3 FROM c`, [a.accountId, owner.userId, a.whatsappConfigId, 10000000 + BULK_CHUNK]);
    expect(await bulkConversationAction({ ...admin.context, userId: admin.userId }, { action: { type: 'assign', agentId: agent.userId }, target: { query: '' } }))
      .toMatchObject({ changed: BULK_CHUNK + 1 });
    // The first part waits longer, so a slow action is told by its last part with the whole number.
    expect((await jobs()).map((job) => Math.round(job.wait / 10) * 10)).toEqual([300, 30]);
    expect(await run()).toEqual(['later', 'told']);
    expect((await emails()).map((e) => e.title)).toEqual([`${BULK_CHUNK + 1} chats were assigned to you`]);
    await q("DELETE FROM contacts WHERE account_id=$1 AND phone LIKE '9170%'", [a.accountId]);
  });

  it('a chat closed meanwhile is not told, alone or among several', async () => {
    await choose();
    const id = await chat();
    await assign(id, agent.userId);
    const close = (chatId: string) => q("UPDATE conversations SET status='closed' WHERE id=$1", [chatId]);
    await close(id);
    expect(await run()).toEqual(['stale']);
    await nothingSent();
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    const ids = [await chat(), await chat(), await chat()];
    await bulk(ids, agent.userId);
    await close(ids[0]);
    expect(await run()).toEqual(['told']);
    expect((await emails()).map((e) => e.title)).toEqual(['2 chats were assigned to you']);
  });

  it('a member who left, or may not see the chat any more, gets nothing', async () => {
    await choose();
    await assign(await chat(), agent.userId);
    const [job] = await jobs();
    // Channel access removed.
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
    expect(await runAssignmentAlert(a.accountId, job.payload)).toBe('stale');
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
    // A custom role without chats; one that sees chats is told, also while agents see only their own.
    const give = async (access: CustomRole['access']) => {
      const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access)
        VALUES(${a.accountId}::uuid,${`Role ${randomUUID().slice(0, 8)}`},'admin',${JSON.stringify(access)}::jsonb) RETURNING id::text AS id`;
      await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role=${standingRole({ baseRole: 'admin', access })},custom_role_id=${role.id}::uuid
        WHERE account_id=${a.accountId}::uuid AND user_id=${agent.userId}::uuid`;
    };
    try {
      await give({ chats: 'none' });
      expect(await runAssignmentAlert(a.accountId, job.payload)).toBe('stale');
      await nothingSent();
      await give({ chats: 'agent' });
      await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned'", [a.accountId]);
      expect(await runAssignmentAlert(a.accountId, job.payload)).toBe('told');
    } finally {
      await q("UPDATE account_memberships SET role='agent',custom_role_id=NULL WHERE account_id=$1 AND user_id=$2", [a.accountId, agent.userId]);
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
    }
    // Removed from the workspace.
    await q('DELETE FROM notification_email_queue WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM notification_push_queue WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    await assign(await chat(), agent.userId);
    const [{ created_at }] = await q('SELECT created_at FROM account_memberships WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
    expect(await run()).toEqual(['stale']);
    await q("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',$3)", [a.accountId, agent.userId, created_at]);
    await nothingSent();
  });

  it('with the switch off a stored choice queues a job that does nothing, and a bulk action queues none', async () => {
    await choose();
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
    await assign(await chat(), agent.userId);
    await bulk([await chat(), await chat()], agent.userId);
    expect(await run()).toEqual(['off']);
    await nothingSent();
  });

  it('goes at once only where an admin chose it, else with the digest; quiet hours hold both back', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    await choose();
    await assign(await chat(), agent.userId);
    await run();
    expect((await emails()).map((e) => e.instant)).toEqual([false]);
    expect(await sendInstantAlertEmails(a.accountId, { send })).toMatchObject({ sent: 0 });

    await q("INSERT INTO workspace_alert_settings(account_id,instant_events) VALUES($1,'{conversation_assigned}')", [a.accountId]);
    const now = new Date();
    const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    await q(`INSERT INTO member_preferences(account_id,user_id,quiet_enabled,quiet_start,quiet_end,quiet_time_zone) VALUES($1,$2,true,$3,$4,'UTC')`,
      [a.accountId, agent.userId, (minute + 1430) % 1440, (minute + 30) % 1440]);
    await assign(await chat(), agent.userId);
    await run();
    expect((await emails()).map((e) => e.instant)).toEqual([false, true]);
    expect(await sendInstantAlertEmails(a.accountId, { send, now })).toMatchObject({ claimed: 0, sent: 0 });
    expect(await sendNotificationDigest(a.accountId, { send, now })).toMatchObject({ claimed: 0, sent: 0 });
    // Out of quiet hours: at once, and the digest keeps only the first.
    await q('UPDATE member_preferences SET quiet_enabled=false WHERE account_id=$1', [a.accountId]);
    expect(await sendInstantAlertEmails(a.accountId, { send })).toMatchObject({ claimed: 1, sent: 1 });
    expect(mails[0].subject).toContain('A chat was assigned to you');
    expect(await sendNotificationDigest(a.accountId, { send })).toMatchObject({ claimed: 1, sent: 1 });
  });

  it('never reaches another workspace', async () => {
    const { b } = pair;
    await choose(b.users.agent);
    const mine = await chat(), theirs = await chat(b);
    await assign(theirs, b.users.agent.userId, b.users.admin, b);
    expect(await jobs()).toEqual([]);
    const [job] = await jobs(b.accountId);
    // The same ids under this workspace, and this workspace's chat under theirs.
    expect(await runAssignmentAlert(a.accountId, job.payload)).toBe('stale');
    expect(await runAssignmentAlert(b.accountId, { ...job.payload, conversationIds: [mine] })).toBe('stale');
    // Nor does a bulk job read another workspace's parts.
    const bulkId = randomUUID();
    await q('INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES($1,$2,$3,$4)', [ASSIGNMENT_ALERT_JOB, b.accountId,
      JSON.stringify({ ...job.payload, bulkId, part: 0, parts: 1 }), `assignment-alert-bulk:${bulkId}:0`]);
    expect(await runAssignmentAlert(a.accountId, { ...job.payload, agentId: agent.userId, bulkId, part: 0, parts: 1 })).toBe('stale');
    await nothingSent();
    expect(await emails(b.accountId)).toEqual([]);
    expect(await runAssignmentAlert(b.accountId, job.payload)).toBe('told');
  });

  it('an error in the trigger never undoes the assignment, for a member or for the worker', async () => {
    await choose();
    await q(`ALTER TABLE jobs ADD CONSTRAINT a03_alert_test CHECK (type <> '${ASSIGNMENT_ALERT_JOB}') NOT VALID`);
    try {
      for (const by of [admin, 'system'] as const) {
        const id = await chat();
        expect(await assign(id, agent.userId, by)).toBe(1);
        expect(await q('SELECT assigned_agent_id::text AS assignee FROM conversations WHERE id=$1', [id])).toEqual([{ assignee: agent.userId }]);
      }
    } finally {
      await q('ALTER TABLE jobs DROP CONSTRAINT a03_alert_test');
    }
    expect(await jobs()).toEqual([]);
    expect(await inApp()).toHaveLength(2);
  });

  it('refuses a job with a wrong payload', async () => {
    const good = { agentId: agent.userId, conversationIds: [randomUUID()], at: new Date().toISOString() };
    expect(await runAssignmentAlert(a.accountId, good)).toBe('stale');
    for (const bad of [{}, { ...good, agentId: 'x' }, { ...good, conversationIds: [] }, { ...good, conversationIds: ['x'] }, { ...good, at: 'soon' },
      { ...good, bulkId: randomUUID() }, { ...good, bulkId: randomUUID(), part: 1, parts: 1 }])
      await expect(runAssignmentAlert(a.accountId, bad), JSON.stringify(bad)).rejects.toThrow('Invalid assignment alert job');
  });
});
