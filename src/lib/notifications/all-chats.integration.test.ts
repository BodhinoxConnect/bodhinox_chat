// v1.1-l on PostgreSQL with the constrained roles: who gets "every new message" and "new leads", the shared
// 5-minute window with assigned_message, the hourly cap, channel and team visibility, tenancy, the switch,
// the new owner's default and the auth role's narrow insert, and the widened checks.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({ send: vi.fn().mockResolvedValue({ accepted: ['integration'] }) }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: mail.send, close: vi.fn() }) } }));

import { createWorkspace } from '@/lib/account/workspaces';
import { signInWithGoogle } from '@/lib/auth/google-oidc';
import { signup } from '@/lib/auth/service';
import type { AuthContext } from '@/lib/auth/session';
import { disconnectDatabases, getAuthPrisma, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { CHAT_ALERT_EVENTS, INBOUND_ALERT_HOURLY_CAP, notifyAssignedMessage, notifyInboundAlerts } from '@/lib/notifications/emit';
import { handleCoexistenceChange } from '@/lib/whatsapp/coexistence-webhooks';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { ingestInboundMessage, type MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { getNotificationPreferences, parsePreferenceUpdate, saveNotificationPreferences } from './preferences';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), agent2A = randomUUID(), quietA = randomUUID(), ownerB = randomUUID();
const wa1 = randomUUID(), wa2 = randomUUID(), waB = randomUUID();
const users: string[] = [ownerA, agentA, agent2A, quietA, ownerB];
const seed = String(Date.now()).slice(-8);
const MARKER = `secret-${randomUUID()}`;
const EVENTS = ['new_message_any', 'new_lead'] as const;
let db: pg.Client;
let phones = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

interface Chat { account: string; user: string; contact: string; conversation: string }
async function chat(opts: { account?: string; wa?: string; assignee?: string | null; contact?: string; name?: string } = {}): Promise<Chat> {
  const account = opts.account ?? A, user = account === A ? ownerA : ownerB;
  const contact = opts.contact ?? (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [account, user, `91${seed}${String(++phones).padStart(4, '0')}`, opts.name ?? 'Asha']))[0].id;
  const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [account, user, contact, opts.wa ?? (account === A ? wa1 : waB), opts.assignee ?? null]))[0].id;
  // The trigger's "assigned to you" row: these chats were assigned long before the message.
  await q('DELETE FROM notifications WHERE conversation_id=$1', [conversation]);
  return { account, user, contact, conversation };
}
/** The customer writes: stored and the assignee alerted as the webhook does; returns the queued job's payload. */
async function write(c: Chat, text = `${MARKER} hello`, createdAt = new Date()): Promise<MessageActionsPayload> {
  const result = await ingestInboundMessage({ accountId: c.account, userId: c.user, contactId: c.contact, conversationId: c.conversation,
    contentType: 'text', contentText: text, mediaUrl: null, mediaType: null, metaMessageId: `wamid.${randomUUID()}`, createdAt,
    replyToMessageId: null, interactiveReplyId: null, wasContactCreated: false, wasConversationCreated: false } as Parameters<typeof ingestInboundMessage>[0]);
  return (await q("SELECT payload FROM jobs WHERE type='inbound.actions' AND dedupe_key=$1", [`inbound:${result.messageId}`]))[0].payload;
}
const tell = (job: MessageActionsPayload) => notifyInboundAlerts({ accountId: job.accountId, conversationId: job.conversationId,
  contactId: job.contactId, messageId: job.messageId, isFirstInboundMessage: job.isFirstInboundMessage });
/** Opts a member in: in-app, email and push on unless told otherwise. */
const choose = (user: string, event: string, on = [true, true, true], account = A) => q(`INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push)
  VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(account_id,user_id,event) DO UPDATE SET in_app=EXCLUDED.in_app,email=EXCLUDED.email,push=EXCLUDED.push`, [account, user, event, ...on]);
const both = async (user: string, account = A) => { for (const event of EVENTS) await choose(user, event, [true, true, true], account); };
/** "type user" of every chat alert in this chat, in-app rows. */
const told = async (c: Chat) => (await q("SELECT type, user_id::text FROM notifications WHERE conversation_id=$1 AND type=ANY($2) ORDER BY created_at, type, user_id",
  [c.conversation, [...CHAT_ALERT_EVENTS]])).map((row) => `${row.type} ${row.user_id}`);
const queued = async (c: Chat) => ({
  email: (await q('SELECT count(*)::int AS n FROM notification_email_queue WHERE account_id=$1 AND link=$2 AND event=ANY($3)', [c.account, `/inbox?c=${c.conversation}`, [...EVENTS]]))[0].n,
  push: (await q('SELECT count(*)::int AS n FROM notification_push_queue WHERE account_id=$1 AND conversation_id=$2 AND event=ANY($3)', [c.account, c.conversation, [...EVENTS]]))[0].n,
});
const age = async (minutes: number) => {
  for (const table of ['notifications', 'notification_email_queue', 'notification_push_queue'])
    await q(`UPDATE ${table} SET created_at=created_at - make_interval(mins => $2) WHERE account_id=$1`, [A, minutes]);
};
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error as { code?: string }).code ?? 'other');

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)('[INB] alerts for every new message and new leads on PostgreSQL (v1.1-l)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const roles = [await getPrisma().$queryRaw<{ r: string }[]>`SELECT current_user AS r`, await getWorkerPrisma().$queryRaw<{ r: string }[]>`SELECT current_user AS r`,
      await getAuthPrisma().$queryRaw<{ r: string }[]>`SELECT current_user AS r`].map((rows) => rows[0].r);
    if (roles.join() !== 'bodhinox_app,bodhinox_worker,bodhinox_auth') throw new Error('Requires constrained test credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) SELECT x, x::text || '@example.invalid', 'All chats', 'test-only-hash', now() FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'All chats A',$2),($3,'All chats B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'admin'),($6,$7,'owner')",
      [A, ownerA, agentA, agent2A, quietA, B, ownerB]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,display_name) VALUES
      ($1,$4,$5,$6,'enc','connected','One'),($2,$4,$5,$7,'enc','connected','Two'),($3,$8,$9,$10,'enc','connected','B')`,
      [wa1, wa2, waB, A, ownerA, `pn-${seed}-l1`, `pn-${seed}-l2`, B, ownerB, `pn-${seed}-lb`]);
  });
  beforeEach(async () => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    for (const name of ['WHATSAPP_CONSENT_SETTINGS_ENABLED', 'NEW_WORKSPACE_PLAN', 'NEW_WORKSPACE_TRIAL_PLAN', 'NEW_WORKSPACE_TRIAL_DAYS', 'TERMS_VERSION']) vi.stubEnv(name, undefined);
    for (const table of ['notification_push_queue', 'notification_email_queue', 'notifications', 'notification_preferences', 'workspace_inbox_settings', 'member_channel_scopes', 'teams'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[]) OR owner_user_id=ANY($2::uuid[])', [[A, B], users]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('a first-ever message is one new lead alert (title only) instead of a message alert, for opted-in members only', async () => {
    await both(ownerA);
    const c = await chat();
    const job = await write(c);
    await tell(job);
    expect(await told(c)).toEqual([`new_lead ${ownerA}`]);
    expect(await queued(c)).toEqual({ email: 1, push: 1 });
    expect((await q('SELECT title, body, link, contact_id FROM notifications WHERE conversation_id=$1', [c.conversation]))[0])
      .toEqual({ title: 'A new lead wrote in', body: null, link: `/inbox?c=${c.conversation}`, contact_id: c.contact });
    // The same contact in another chat is not a new lead.
    const second = await chat({ contact: c.contact, wa: wa2 });
    await tell(await write(second));
    expect(await told(second)).toEqual([`new_message_any ${ownerA}`]);
    // The email queue outlives contact erasure, so the name is not stored there either.
    expect(await q('SELECT DISTINCT body FROM notification_email_queue WHERE account_id=$1', [A])).toEqual([{ body: null }]);
  });

  it('alerts once per chat in 5 minutes, again after it, never twice for one message, and stores no message text', async () => {
    await both(ownerA);
    const c = await chat();
    await tell(await write(c));
    await tell(await write(c));
    expect(await told(c)).toEqual([`new_lead ${ownerA}`]);
    await age(6);
    const job = await write(c);
    await tell(job);
    expect(await told(c)).toEqual([`new_lead ${ownerA}`, `new_message_any ${ownerA}`]);
    // A replay, inside the window and after it, adds no row anywhere.
    await tell(job);
    await age(6);
    await tell(job);
    expect(await told(c)).toHaveLength(2);
    expect(await queued(c)).toEqual({ email: 2, push: 2 });
    // Email-only and push-only members are held by the same window.
    await choose(ownerA, 'new_message_any', [false, false, true]);
    await tell(await write(c));
    await tell(await write(c));
    expect(await queued(c)).toEqual({ email: 2, push: 3 });
    for (const table of ['notifications', 'notification_email_queue', 'notification_push_queue'])
      expect((await q(`SELECT count(*)::int AS n FROM ${table} t WHERE account_id=$1 AND to_jsonb(t)::text LIKE $2`, [A, `%${MARKER}%`]))[0].n, table).toBe(0);
  });

  it('in an assigned chat tells only the assignee, and never on top of assigned_message', async () => {
    await choose(ownerA, 'new_message_any');
    await choose(agentA, 'new_message_any');
    const c = await chat({ assignee: agentA });
    await tell(await write(c));
    expect(await told(c)).toEqual([`assigned_message ${agentA}`]);
    // Assigned-message alerts switched off: the assignee gets the new event instead.
    await choose(agentA, 'assigned_message', [false, false, false]);
    const c2 = await chat({ assignee: agentA });
    await tell(await write(c2));
    expect(await told(c2)).toEqual([`new_message_any ${agentA}`]);
  });

  it('a chat this message got assigned adds no second in-app row for the assignee, only email and push', async () => {
    await choose(agentA, 'new_message_any');
    await choose(ownerA, 'new_lead');
    const c = await chat();
    const job = await write(c, 'hi', new Date(Date.now() - 5_000));
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.conversation, agentA]);
    await tell(job);
    expect(await q('SELECT type FROM notifications WHERE conversation_id=$1 AND user_id=$2', [c.conversation, agentA])).toEqual([{ type: 'conversation_assigned' }]);
    expect(await told(c)).toEqual([`new_lead ${ownerA}`]);
    expect(await queued(c)).toEqual({ email: 2, push: 2 });
    // The next message, after the window, is news again.
    await age(6);
    await choose(agentA, 'assigned_message', [false, false, false]);
    await tell(await write(c));
    expect(await told(c)).toContain(`new_message_any ${agentA}`);
  });

  it('holds assigned_message back for someone just told about that chat by the new event', async () => {
    await choose(ownerA, 'new_message_any', [false, true, false]);
    const c = await chat();
    await tell(await write(c));
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.conversation, ownerA]);
    await write(c);
    expect(await told(c)).toEqual([]);
    await age(6);
    const tx = (messageId: string) => withTenant({ accountId: A, role: 'owner' }, (t) =>
      notifyAssignedMessage(t, { accountId: A, conversationId: c.conversation, contactId: c.contact, messageId }), getWorkerPrisma());
    expect((await tx(randomUUID())).inApp).toEqual([ownerA]);
  });

  it('respects channel access and the "assigned or team" visibility', async () => {
    for (const user of [ownerA, agentA, agent2A]) await both(user);
    // agentA is limited to number two.
    await q("INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)", [A, agentA]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, agentA, wa2]);
    const one = await chat();
    await tell(await write(one));
    expect((await told(one)).sort()).toEqual([`new_lead ${ownerA}`, `new_lead ${agent2A}`].sort());
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [A]);
    await q('DELETE FROM notification_preferences WHERE user_id=$1', [agentA]);
    // Assigned to agentA: without the setting every member sees it, with it only a teammate or an admin does.
    const open = await chat({ assignee: agentA });
    await tell(await write(open));
    expect(await told(open)).toContain(`new_lead ${agent2A}`);
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
    const closed = await chat({ assignee: agentA });
    await tell(await write(closed));
    expect(await told(closed)).toContain(`new_lead ${ownerA}`);
    expect(await told(closed)).not.toContain(`new_lead ${agent2A}`);
    const team = (await q("INSERT INTO teams(account_id,name) VALUES($1,'Sales') RETURNING id", [A]))[0].id;
    await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3),($1,$2,$4)', [A, team, agentA, agent2A]);
    const shared = await chat({ assignee: agentA });
    await tell(await write(shared));
    expect(await told(shared)).toContain(`new_lead ${agent2A}`);
  });

  it('500 messages in 500 chats leave exactly the hourly cap, also when they run at once', async () => {
    await choose(ownerA, 'new_message_any', [true, false, true]);
    const rows = await q(`WITH c AS (INSERT INTO contacts(account_id,user_id,phone,name) SELECT $1,$2,'92'||$3||lpad(i::text,4,'0'),'Bulk' FROM generate_series(1,500) i RETURNING id)
      INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) SELECT $1,$2,c.id,$4 FROM c RETURNING id, contact_id`, [A, ownerA, seed, wa1]);
    for (let i = 0; i < rows.length; i += 5)
      await Promise.all(rows.slice(i, i + 5).map((row) => notifyInboundAlerts({ accountId: A, conversationId: row.id, contactId: row.contact_id, messageId: randomUUID(), isFirstInboundMessage: true })));
    for (const [table, column] of [['notifications', 'type'], ['notification_push_queue', 'event']])
      expect((await q(`SELECT count(*)::int AS n FROM ${table} WHERE account_id=$1 AND user_id=$2 AND ${column}='new_message_any'`, [A, ownerA]))[0].n).toBe(INBOUND_ALERT_HOURLY_CAP);
    // An hour later there is room again.
    await age(61);
    await notifyInboundAlerts({ accountId: A, conversationId: rows[499].id, contactId: rows[499].contact_id, messageId: randomUUID(), isFirstInboundMessage: false });
    expect((await q("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND type='new_message_any'", [A]))[0].n).toBe(INBOUND_ALERT_HOURLY_CAP + 1);
  });

  it('reads both queues by member and time through an index once a member has a long history', async () => {
    await q('BEGIN');
    try {
      for (const [table, columns, values] of [['notification_email_queue', ',title', ",'t'"], ['notification_push_queue', '', '']]) {
        await q(`INSERT INTO ${table}(account_id,user_id,event,created_at,sent_at${columns})
          SELECT $1,$2,'new_message_any',now() - make_interval(hours => i),now()${values} FROM generate_series(2,5000) i`, [A, ownerA]);
        await q(`ANALYZE ${table}`);
        const plan = await q(`EXPLAIN SELECT count(*) FROM ${table} WHERE account_id=$1 AND user_id=$2
          AND event IN ('new_message_any','new_lead') AND created_at > now() - interval '1 hour'`, [A, ownerA]);
        expect(JSON.stringify(plan)).toContain(`${table}_member_time_idx`);
      }
    } finally { await q('ROLLBACK'); }
  });

  it('[SEC-01] never crosses workspaces', async () => {
    await both(ownerA);
    await both(ownerB, B);
    const a = await chat(), b = await chat({ account: B });
    await tell(await write(a));
    expect(await q('SELECT 1 FROM notifications WHERE account_id=$1', [B])).toEqual([]);
    const before = (await q('SELECT count(*)::int AS n FROM notifications'))[0].n;
    await notifyInboundAlerts({ accountId: A, conversationId: b.conversation, contactId: b.contact, messageId: randomUUID(), isFirstInboundMessage: true });
    expect((await q('SELECT count(*)::int AS n FROM notifications'))[0].n).toBe(before);
    await tell(await write(b));
    const asOwnerA: TenantContext = { accountId: A, userId: ownerA, role: 'owner' };
    expect(await withTenant(asOwnerA, (tx) => tx.$queryRaw`SELECT 1 FROM notification_preferences WHERE account_id=${B}::uuid`)).toEqual([]);
    expect(await withTenant(asOwnerA, (tx) => tx.$queryRaw`SELECT 1 FROM notifications WHERE account_id=${B}::uuid`)).toEqual([]);
  });

  it('switch off: stored choices raise nothing and the two events are neither listed nor accepted', async () => {
    const asOwnerA: TenantContext = { accountId: A, userId: ownerA, role: 'owner' };
    const saved = await saveNotificationPreferences(asOwnerA, parsePreferenceUpdate({ preferences: EVENTS.map((event) => ({ event, in_app: true, email: false, push: true })) }));
    expect(saved.filter((p) => (EVENTS as readonly string[]).includes(p.event)).map((p) => p.push)).toEqual([true, true]);
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', '');
    const c = await chat();
    await tell(await write(c));
    expect(await told(c)).toEqual([]);
    expect((await getNotificationPreferences(asOwnerA)).map((p) => p.event)).not.toEqual(expect.arrayContaining([...EVENTS]));
    expect(() => parsePreferenceUpdate({ preferences: [{ event: 'new_lead', in_app: true, email: false }] })).toThrow('Unknown notification event.');
  });

  it('the whole inbound job: STOP, a blocked contact and a business echo raise nothing; an ordinary message does, once', async () => {
    await both(ownerA);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const stop = await chat(), blocked = await chat(), echo = await chat(), plain = await chat();
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contact]);
    await processInboundActions(await write(stop, 'STOP'));
    await processInboundActions(await write(blocked));
    await q('UPDATE whatsapp_config SET coexistence_onboarded_at=now() WHERE id=$1', [wa1]);
    const to = (await q('SELECT phone FROM contacts WHERE id=$1', [echo.contact]))[0].phone as string;
    const from = `1555${seed.slice(-7)}`;
    await handleCoexistenceChange({ accountId: A, phoneNumberId: `pn-${seed}-l1`, field: 'smb_message_echoes', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: from },
      message_echoes: [{ from, to, id: `wamid.${randomUUID()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'from the phone' } }],
    } }, async () => echo.contact);
    expect(await q('SELECT sender_type FROM messages WHERE conversation_id=$1', [echo.conversation])).toEqual([{ sender_type: 'agent' }]);
    // The real echo webhook stores an outbound row and queues no inbound.actions job, the only place that raises these alerts.
    expect(await q("SELECT 1 FROM jobs WHERE type='inbound.actions' AND payload->>'conversationId'=$1", [echo.conversation])).toEqual([]);
    for (const c of [stop, blocked, echo]) expect(await told(c)).toEqual([]);
    const job = await write(plain);
    await processInboundActions(job);
    await processInboundActions(job);
    expect(await told(plain)).toEqual([`new_lead ${ownerA}`]);
  });

  describe('a new workspace', () => {
    const stored = (user: string) => q('SELECT event, in_app, email, push FROM notification_preferences WHERE user_id=$1 ORDER BY event', [user]);
    const DEFAULTS = [{ event: 'new_lead', in_app: true, email: false, push: true }, { event: 'new_message_any', in_app: true, email: false, push: true }];
    const account = async () => {
      vi.stubEnv('SMTP_URL', 'smtp://all-chats.integration.invalid');
      vi.stubEnv('AUTH_EMAIL_FROM', 'integration@example.invalid');
      vi.stubEnv('APP_URL', 'https://all-chats.integration.test');
      const email = `${randomUUID()}@example.invalid`;
      await signup({ email, password: 'A-long-test-password-42', fullName: 'New owner' });
      const id = (await q('SELECT id FROM auth_users WHERE email=$1', [email]))[0].id as string;
      users.push(id);
      return id;
    };
    const google = async () => {
      const email = `${randomUUID()}@example.invalid`;
      await signInWithGoogle({ subject: `g-${randomUUID()}`, email, name: 'Google owner' }, null).catch(() => undefined);
      const id = (await q('SELECT id FROM auth_users WHERE email=$1', [email]))[0].id as string;
      users.push(id);
      return id;
    };

    it('starts its owner with in-app and push on (email sign-up, Google and "Create workspace"), and stores nothing while the switch is off', async () => {
      expect(await stored(await account())).toEqual(DEFAULTS);
      expect(await stored(await google())).toEqual(DEFAULTS);
      const ctx = { userId: quietA, accountId: A, role: 'admin' } as AuthContext;
      const created = await createWorkspace(ctx, `All chats ${seed}`);
      expect(await q('SELECT account_id::text, user_id::text, event FROM notification_preferences WHERE user_id=$1 ORDER BY event', [quietA]))
        .toEqual(DEFAULTS.map(({ event }) => ({ account_id: created.accountId, user_id: quietA, event })));
      vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', '');
      expect(await stored(await account())).toEqual([]);
      expect(await stored(await google())).toEqual([]);
    });

    it('an invited member gets no stored choice', async () => {
      const { createHash, randomBytes } = await import('node:crypto');
      const { joinInvitedWorkspace } = await import('@/lib/auth/service');
      const member = randomUUID(), invitation = randomUUID();
      users.push(member);
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Invited','test-only-hash')", [member, `${member}@example.invalid`]);
      await q("INSERT INTO account_invitations(id,account_id,token_hash,role,created_by_user_id,expires_at) VALUES($1,$2,$3,'agent',$4,now()+interval '1 day')",
        [invitation, A, createHash('sha256').update(randomBytes(32)).digest('hex'), ownerA]);
      await getAuthPrisma().$transaction((tx) => joinInvitedWorkspace(tx, { id: invitation, account_id: A, role: 'agent' } as Parameters<typeof joinInvitedWorkspace>[1],
        { id: member, fullName: 'Invited', email: `${member}@example.invalid` }));
      expect(await q('SELECT role FROM account_memberships WHERE user_id=$1', [member])).toEqual([{ role: 'agent' }]);
      expect(await stored(member)).toEqual([]);
    });

    it('[SEC-01] the auth role may insert only its own account and user, for these two events, and nothing else', async () => {
      const auth = new pg.Client({ connectionString: authUrl });
      await auth.connect();
      const attempt = (sql: string, params: unknown[] = []) => code((async () => {
        await auth.query('BEGIN');
        try {
          await auth.query("SELECT set_config('app.user_id',$1,true),set_config('app.account_id',$2,true),set_config('app.account_role','owner',true)", [ownerA, A]);
          await auth.query(sql, params);
        } finally { await auth.query('ROLLBACK'); }
      })());
      const insert = 'INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,$3,true,false,true)';
      try {
        expect(await attempt(insert, [A, ownerA, 'new_lead'])).toBeNull();
        expect(await attempt(insert, [A, agentA, 'new_lead'])).toBe('42501');
        expect(await attempt(insert, [B, ownerB, 'new_lead'])).toBe('42501');
        expect(await attempt(insert, [A, ownerA, 'mention'])).toBe('42501');
        expect(await attempt('SELECT event FROM notification_preferences')).toBe('42501');
        expect(await attempt('UPDATE notification_preferences SET push=false')).toBe('42501');
        expect(await attempt('DELETE FROM notification_preferences')).toBe('42501');
      } finally { await auth.end(); }
    });
  });

  it('the four checks are validated, keep every earlier value, take the two new ones and refuse others', async () => {
    const before = ['assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
      'automation_notice', 'webhook_disabled', 'appointment_no_show', 'support_update', 'flow_failed', 'handoff_unassigned', 'incoming_call', 'missed_call'];
    const events = [...before, 'number_quality', 'usage_limit', ...EVENTS];
    const types = [...before, 'conversation_assigned', 'whatsapp_number_health', 'payment_received', 'billing', 'low_stock', 'payment_exception', 'instagram_account_health', ...EVENTS];
    const inserts: [string, string[], string][] = [
      ['notifications', types, "INSERT INTO notifications(account_id,user_id,type,title) VALUES($1,$2,$3,'t')"],
      ['notification_preferences', events, 'INSERT INTO notification_preferences(account_id,user_id,event) VALUES($1,$2,$3)'],
      ['notification_email_queue', events, "INSERT INTO notification_email_queue(account_id,user_id,event,title) VALUES($1,$2,$3,'t')"],
      ['notification_push_queue', events, 'INSERT INTO notification_push_queue(account_id,user_id,event) VALUES($1,$2,$3)'],
    ];
    for (const [table, values, sql] of inserts) {
      for (const value of values) expect(await code(q(sql, [A, ownerA, value])), `${table} ${value}`).toBeNull();
      expect(await code(q(sql, [A, ownerA, 'not_an_event'])), table).toBe('23514');
    }
    expect((await q("SELECT count(*)::int AS n FROM pg_constraint WHERE convalidated AND conname IN ('notifications_type_check','notification_preferences_event_check','notification_email_queue_event_check','notification_push_queue_event_check')"))[0].n).toBe(4);
  });
});
