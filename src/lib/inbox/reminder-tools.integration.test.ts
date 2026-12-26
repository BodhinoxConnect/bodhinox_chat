// A04 (197) on a real PostgreSQL: a reminder about one message, and one that also comes by email. The routes (sessions, CSRF, RLS), the
// job and the email queue are real; only the mail server is a fake.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { GET as listRoute, POST as createRoute } from '@/app/api/inbox/reminders/route';
import { PATCH as changeRoute } from '@/app/api/inbox/reminders/[id]/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runDueReminders } from '@/lib/inbox/reminders';
import { withJobScope } from '@/lib/jobs/scope';
import { sendNotificationDigest, type DigestMessage } from '@/lib/notifications/digest';
import { sendInstantAlertEmails } from '@/lib/notifications/instant-email';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const databases = fixtureDatabaseUrls();
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
const MINUTE = 60_000;
const URL_ = '/api/inbox/reminders';

describe.skipIf(!databases)('[TEN-01] reminders on one message and by email (A04 197)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, agent: FixtureUser, admin: FixtureUser;
  let mails: DigestMessage[] = [], n = 0;
  const send = async (message: DigestMessage) => { mails.push(message); };
  const logs: unknown[] = [];

  async function chat(t: TenantFixture = a) {
    const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'secret-words customer') RETURNING id::text",
      [t.accountId, t.users.owner.userId, `9197${String(Date.now()).slice(-5)}${100 + ++n}`]))[0].id;
    const id = (await q("INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,status) VALUES($1,$2,$3,'whatsapp',$4,'open') RETURNING id::text",
      [t.accountId, t.users.owner.userId, contact, t.whatsappConfigId]))[0].id;
    const message = (await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id)
      VALUES($1,$2,'customer','text','secret-words','delivered',$3) RETURNING id::text`, [t.accountId, id, `x.${randomUUID()}`]))[0].id;
    return { id, message };
  }
  const post = async (conversation: string, body: Record<string, unknown> = {}, user = agent) => answer(await callRoute(createRoute, await signedRequest(user, 'POST', URL_,
    { conversation_id: conversation, remind_at: new Date(Date.now() + 60 * MINUTE).toISOString(), note: 'secret-words note', ...body })));
  const patch = async (id: string, body: unknown, user = agent) =>
    answer(await callRoute((request: Request) => changeRoute(request, { params: Promise.resolve({ id }) }), await signedRequest(user, 'PATCH', `${URL_}/${id}`, body)));
  const list = async (conversation: string) => (await answer(await callRoute(listRoute, await signedRequest(agent, 'GET', `${URL_}?conversation_id=${conversation}`)))).body;
  /** The reminder comes due, and the worker runs both jobs. */
  const fire = async (id: string) => {
    await q("UPDATE conversation_reminders SET remind_at=now()-interval '1 minute',created_at=now()-interval '1 hour' WHERE id=$1", [id]);
    await withJobScope({ accountId: a.accountId, role: 'owner' }, () => runDueReminders(a.accountId));
    await sendInstantAlertEmails(a.accountId, { send });
  };
  const alert = async (id: string) => (await q('SELECT user_id::text,title,body,link FROM notifications WHERE account_id=$1 AND dedupe_key=$2', [a.accountId, `reminder:${id}`]))[0];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'remind' });
    a = pair.a;
    ({ agent, admin } = a.users);
  }, 120_000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ INBOX_SCHEDULE_TOOLS_ENABLED: 'true', INSTANT_ALERT_EMAIL_ENABLED: '', SMTP_URL: 'smtp://127.0.0.1:1', AUTH_EMAIL_FROM: 'a@example.invalid',
      APP_URL: 'https://app.example.test' })) vi.stubEnv(k, v);
    mails = [];
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
    await q('DELETE FROM notification_email_queue WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM conversation_reminders WHERE account_id=$1', [a.accountId]);
  });
  afterEach(() => {
    expect(JSON.stringify([logs, mails])).not.toContain('secret-words');
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is emailed once, to its member only, and its alert opens the message', async () => {
    const c = await chat();
    const made = await post(c.id, { message_id: c.message, also_email: true });
    expect(made).toMatchObject({ status: 201, body: { reminder: { message_id: c.message, also_email: true } } });
    expect(await list(c.id)).toMatchObject({ email_available: true, reminders: [{ message_id: c.message, also_email: true }] });
    const { id } = made.body.reminder;
    await fire(id);
    await fire(id).catch(() => undefined);
    await q("UPDATE notification_email_queue SET created_at=now()-interval '11 minutes' WHERE account_id=$1", [a.accountId]);
    await sendNotificationDigest(a.accountId, { send });
    expect(mails.map((mail) => mail.to)).toEqual([agent.email]);
    expect(await alert(id)).toMatchObject({ user_id: agent.userId, link: `/inbox?c=${c.id}&m=${c.message}` });
    expect(`${mails[0].text}`).toContain(`/inbox?c=${c.id}&m=${c.message}`);
  });

  it('without the wish nothing is emailed; the wish can change while it waits', async () => {
    const c = await chat();
    const plain = (await post(c.id)).body.reminder;
    expect(plain).toMatchObject({ message_id: null, also_email: false });
    await fire(plain.id);
    expect(mails).toEqual([]);
    const { id } = (await post(c.id, { also_email: true })).body.reminder;
    expect(await patch(id, { also_email: false }, admin)).toMatchObject({ status: 404 });
    expect(await patch(id, { also_email: false })).toMatchObject({ status: 200, body: { reminder: { also_email: false } } });
    expect(await patch(id, { also_email: true })).toMatchObject({ status: 200, body: { reminder: { also_email: true } } });
    await fire(id);
    expect(mails).toHaveLength(1);
    expect(await patch(id, { also_email: false })).toMatchObject({ status: 404 });
  });

  it('a member who can no longer open the chat, or who left, gets neither the alert nor an email', async () => {
    const c = await chat();
    const lost = (await post(c.id, { also_email: true })).body.reminder.id, left = (await post(c.id, { also_email: true })).body.reminder.id;
    try {
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
      await fire(lost);
      expect([await alert(lost), mails]).toEqual([undefined, []]);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
      await fire(left);
      expect([await alert(left), mails]).toEqual([undefined, []]);
    } finally {
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent') ON CONFLICT DO NOTHING", [a.accountId, agent.userId]);
    }
  });

  it('stays on the chat when its message is deleted', async () => {
    const c = await chat();
    const { id } = (await post(c.id, { message_id: c.message, also_email: true })).body.reminder;
    await q('DELETE FROM messages WHERE id=$1', [c.message]);
    expect((await list(c.id)).reminders).toMatchObject([{ id, message_id: null, conversation_id: c.id }]);
    await fire(id);
    expect(await alert(id)).toMatchObject({ link: `/inbox?c=${c.id}` });
    expect(mails).toHaveLength(1);
  });

  it('takes only a message of that chat, and only from a member who sees the chat', async () => {
    const c = await chat(), other = await chat(), foreign = await chat(pair.b);
    for (const message_id of [other.message, foreign.message, randomUUID()])
      expect(await post(c.id, { message_id })).toMatchObject({ status: 404, body: { code: 'messageNotFound' } });
    // A message hidden from agents is not found either; an admin reads it.
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    await q('UPDATE messages SET hidden_at=now(),hidden_by=$2 WHERE id=$1', [c.message, admin.userId]);
    expect(await post(c.id, { message_id: c.message })).toMatchObject({ status: 404, body: { code: 'messageNotFound' } });
    expect(await post(c.id, { message_id: c.message }, admin)).toMatchObject({ status: 201 });
    expect(await post(foreign.id, { message_id: foreign.message })).toMatchObject({ status: 404, body: { code: 'notFound' } });
    expect(await post(c.id, { message_id: 'x' })).toMatchObject({ status: 400 });
    expect(await post(c.id, { also_email: 'yes' })).toMatchObject({ status: 400 });
    expect((await list(c.id)).reminders).toEqual([]);
    // The key of the database holds the same rule for the workspace.
    await expect(q("INSERT INTO conversation_reminders(account_id,conversation_id,user_id,remind_at,message_id) VALUES($1,$2,$3,now()+interval '1 hour',$4)",
      [a.accountId, c.id, agent.userId, foreign.message])).rejects.toThrow('conversation_reminders_message_fkey');
  });

  it('says that it cannot email on a server without email', async () => {
    vi.stubEnv('SMTP_URL', '');
    const c = await chat();
    expect(await list(c.id)).toMatchObject({ email_available: false });
    expect(await post(c.id, { also_email: true })).toMatchObject({ status: 409, body: { code: 'emailUnavailable' } });
    expect(await post(c.id, { also_email: false })).toMatchObject({ status: 201 });
  });

  it('is as before while the switch is off, also for one made earlier', async () => {
    const c = await chat();
    const early = (await post(c.id, { message_id: c.message, also_email: true })).body.reminder.id;
    vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', '');
    const made = await post(c.id, { message_id: 'anything', also_email: 'anything' });
    expect(made.status).toBe(201);
    expect(Object.keys(made.body.reminder).sort()).toEqual(['conversation_id', 'created_at', 'fired_at', 'id', 'kind', 'note', 'remind_at', 'status', 'updated_at', 'user_id']);
    expect(Object.keys(await list(c.id))).toEqual(['reminders']);
    await fire(early);
    expect(await alert(early)).toMatchObject({ link: `/inbox?c=${c.id}` });
    expect(mails).toEqual([]);
  });
});
