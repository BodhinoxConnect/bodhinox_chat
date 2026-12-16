/// <reference types="vite/client" />
// Khaga Support (migration 20270122000000_khaga_support) on PostgreSQL, through the real member routes:
// a member sees only their own threads (owners and admins read their teammates' but cannot write in
// them), another workspace's thread is not found, writes need a session, the Origin and the CSRF
// header, a retried clientRef stores one message (also two first sends racing), the database refuses
// staff messages from the app role and never lets it read staff_ref or staff_email, a staff reply
// shows a first name only, the switch hides everything, hand-off works from a thread whose Khaga
// answer never came, and a solved thread is rated once. A first message with handoff (page notes sent
// as a ticket) goes straight to the team without Khaga, lands once on a retry, finishes a hand-off whose
// second step never ran, refuses another member's or workspace's notes without writing anything, and
// keeps the session, Origin, CSRF and switch checks. Khaga is mocked. Files, drafts and retention are in
// support-files.integration.test.ts.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const khaga = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@/lib/support/khaga', () => ({
  answerWithKhaga: async () => {
    khaga.calls++;
    return { body: 'Open Settings, then WhatsApp.', notice: null, articleIds: ['user-guide/connect-the-official-whatsapp-cloud-api'] };
  },
}));

import * as list from '@/app/api/support/conversations/route';
import * as one from '@/app/api/support/conversations/[id]/route';
import * as messages from '@/app/api/support/conversations/[id]/messages/route';
import * as csat from '@/app/api/support/conversations/[id]/csat/route';
import * as unread from '@/app/api/support/unread/route';
import * as help from '@/app/api/support/help/route';

const databases = fixtureDatabaseUrls();
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
const tag = randomUUID().slice(0, 8);
const SECRET = `card 4111 ${tag}`;
const STAFF_EMAIL = `asha-${tag}@bodhinox.test`;
const STAFF_REF = `agent-${tag}`;

type Thread = { conversation: Record<string, unknown>; messages: Record<string, unknown>[] };
type Json = Record<string, unknown> & Partial<Thread> & { thread?: Thread };
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(t: TenantFixture, role: FixtureRole, method: string, url: string, body?: unknown,
  opts: { omitCsrf?: boolean; origin?: string } = {}): Promise<{ status: number; json: Json }> {
  const id = /conversations\/([^/]+)/.exec(url)?.[1];
  const handler = (url.endsWith('/messages') ? messages.POST
    : url.endsWith('/csat') ? csat.POST
      : url === '/api/support/unread' ? unread.GET
        : url.startsWith('/api/support/help') ? help.GET
          : (id ? one : list)[method as 'GET' & 'PATCH' & 'POST']) as unknown as Handler;
  const response = await callRoute<Record<string, string>>(handler, await signedRequest(t.users[role], method, url, body, opts), id ? { id } : {});
  return { status: response.status, json: (await response.json()) as Json };
}

const staffReply = (accountId: string, conversationId: string, body: string) => fixtureOwnerPool().query(
  `INSERT INTO support_messages(account_id, conversation_id, author, staff_ref, staff_name, staff_email, body)
   VALUES ($1, $2, 'staff', $3, 'Asha', $4, $5)`, [accountId, conversationId, STAFF_REF, STAFF_EMAIL, body])
  .then(() => fixtureOwnerPool().query("UPDATE support_conversations SET last_author='staff', last_message_at=now() WHERE id=$1", [conversationId]));

describe.skipIf(!databases)('Khaga Support on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  let agentThread = '';

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'support' });
    ({ a, b } = pair);
  }, 60000);
  beforeEach(() => { vi.stubEnv('KHAGA_SUPPORT_ENABLED', 'true'); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('answers 404 support_disabled for every route while the switch is off or the workspace is not listed', async () => {
    vi.stubEnv('KHAGA_SUPPORT_ENABLED', 'false');
    for (const [method, url] of [['GET', '/api/support/conversations'], ['GET', '/api/support/unread'], ['GET', '/api/support/help?q=whatsapp'],
      ['POST', '/api/support/conversations']] as const) {
      const response = await call(a, 'agent', method, url, method === 'POST' ? { message: 'Hi' } : undefined);
      expect(response, url).toMatchObject({ status: 404, json: { code: 'support_disabled' } });
    }
    expect(await call(a, 'agent', 'POST', '/api/support/conversations', { message: 'Hi', handoff: { topic: 'broken' } }))
      .toMatchObject({ status: 404, json: { code: 'support_disabled' } });
    vi.stubEnv('KHAGA_SUPPORT_ENABLED', 'true');
    vi.stubEnv('KHAGA_SUPPORT_ACCOUNTS', b.accountId);
    expect((await call(a, 'agent', 'GET', '/api/support/conversations')).status).toBe(404);
    expect((await call(b, 'agent', 'GET', '/api/support/conversations')).status).toBe(200);
    vi.stubEnv('KHAGA_SUPPORT_ACCOUNTS', '');
    expect(await fixtureOwnerPool().query('SELECT 1 FROM support_conversations WHERE account_id=$1', [a.accountId]).then((r) => r.rowCount)).toBe(0);
  });

  it('starts a thread with Khaga, and a retried first send stores it once', async () => {
    const clientRef = randomUUID();
    const annotation = { id: randomUUID(), path: '/inbox', element: { tag: 'button', role: 'button', label: 'Send' }, note: 'Nothing happens',
      selector: 'main > button', rect: { x: 1, y: 2, width: 3, height: 4 }, viewport: { width: 1280, height: 800 }, screenshot_id: null,
      captured_at: new Date().toISOString() };
    const first = await call(a, 'agent', 'POST', '/api/support/conversations', { message: `How do I connect WhatsApp? ${SECRET}`, clientRef,
      annotations: [annotation] });
    expect(first.status).toBe(201);
    agentThread = String(first.json.id);
    expect(first.json.thread!.conversation).toMatchObject({ status: 'bot', own: true, ticketKey: null, topic: null });
    expect(first.json.thread!.messages.map((m) => m.author)).toEqual(['member', 'khaga']);
    expect(first.json.thread!.messages[0].annotations).toEqual([annotation]);
    expect(first.json.thread!.messages[1].articles).toEqual([expect.objectContaining({ id: 'user-guide/connect-the-official-whatsapp-cloud-api' })]);

    const calls = khaga.calls;
    const retry = await call(a, 'agent', 'POST', '/api/support/conversations', { message: `How do I connect WhatsApp? ${SECRET}`, clientRef });
    expect(retry.status).toBe(200);
    expect(retry.json.id).toBe(agentThread);
    expect(khaga.calls).toBe(calls);
    const again = await call(a, 'agent', 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'And templates?', clientRef: randomUUID() });
    expect(again.status).toBe(201);
    const ref = randomUUID();
    await call(a, 'agent', 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'Once', clientRef: ref });
    const dup = await call(a, 'agent', 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'Once', clientRef: ref });
    expect(dup.status).toBe(200);
    const count = await fixtureOwnerPool().query("SELECT count(*)::int AS n FROM support_messages WHERE conversation_id=$1 AND body='Once'", [agentThread]);
    expect(count.rows[0].n).toBe(1);
  });

  it('[R4] two concurrent first sends with one clientRef start one thread', async () => {
    const clientRef = randomUUID();
    const body = { message: `Race ${tag}`, clientRef };
    const results = await Promise.all([1, 2, 3].map(() => call(a, 'admin', 'POST', '/api/support/conversations', body)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(results.map((r) => r.json.id)).size).toBe(1);
    const threads = await fixtureOwnerPool().query(`SELECT count(DISTINCT m.conversation_id)::int AS n FROM support_messages m
      WHERE m.account_id=$1 AND m.client_ref=$2`, [a.accountId, clientRef]);
    expect(threads.rows[0].n).toBe(1);
  });

  it('shows a member only their own threads; owners and admins read them but cannot write', async () => {
    // Writing locks the row, which the database allows on the author's own rows only: a teammate's thread is not found.
    expect((await call(a, 'viewer', 'GET', `/api/support/conversations/${agentThread}`)).status).toBe(404);
    expect((await call(a, 'viewer', 'GET', '/api/support/conversations')).json.conversations).toEqual([]);
    for (const role of ['owner', 'admin'] as const) {
      const read = await call(a, role, 'GET', `/api/support/conversations/${agentThread}`);
      expect(read.status).toBe(200);
      expect(read.json.conversation).toMatchObject({ own: false, unread: false });
      // The /support page's Mine / Everyone filter and its sections lean on these two flags in the list.
      const listed = (await call(a, role, 'GET', '/api/support/conversations')).json.conversations as { id: string; own: boolean; unread: boolean }[];
      expect(listed.find((c) => c.id === agentThread)).toMatchObject({ own: false, unread: false });
      expect((await call(a, role, 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'Taken over' })).status).toBe(404);
      expect((await call(a, role, 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'resolve' })).status).toBe(404);
      expect((await call(a, role, 'POST', `/api/support/conversations/${agentThread}/csat`, { rating: 'bad' })).status).toBe(404);
    }
    // A plain member's list holds only their own threads.
    const mine = (await call(a, 'agent', 'GET', '/api/support/conversations')).json.conversations as { id: string; own: boolean }[];
    expect(mine.map((c) => c.id)).toContain(agentThread);
    expect(mine.filter((c) => !c.own)).toEqual([]);
    // A viewer can still ask for help in their own thread.
    expect((await call(a, 'viewer', 'POST', '/api/support/conversations', { message: 'Where are broadcasts?' })).status).toBe(201);
  });

  it('keeps threads inside the workspace', async () => {
    for (const role of ['owner', 'admin', 'agent'] as const) {
      expect((await call(b, role, 'GET', `/api/support/conversations/${agentThread}`)).status).toBe(404);
      expect((await call(b, role, 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'x' })).status).toBe(404);
      expect((await call(b, role, 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'handoff' })).status).toBe(404);
      expect((await call(b, role, 'POST', `/api/support/conversations/${agentThread}/csat`, { rating: 'good' })).status).toBe(404);
      expect(JSON.stringify((await call(b, role, 'GET', '/api/support/conversations')).json)).not.toContain(agentThread);
    }
  });

  it('needs a session, the Origin and the CSRF header for writes', async () => {
    const anon = await callRoute(list.GET, new Request('https://crm.tenancy.test/api/support/conversations'));
    expect(anon.status).toBe(401);
    const url = `/api/support/conversations/${agentThread}/messages`;
    expect((await call(a, 'agent', 'POST', url, { message: 'x' }, { omitCsrf: true })).status).toBe(403);
    expect((await call(a, 'agent', 'POST', url, { message: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
    // The SOP app's host is same-site but another origin: refused like any other.
    expect((await call(a, 'agent', 'POST', url, { message: 'x' }, { origin: 'https://support.bodhinoxconnect.in' })).status).toBe(403);
    expect((await call(a, 'agent', 'POST', `/api/support/conversations/${agentThread}/csat`, { rating: 'good' }, { omitCsrf: true })).status).toBe(403);
    expect((await call(a, 'agent', 'POST', url, { message: 'x', extra: 1 })).status).toBe(400);
    expect((await call(a, 'agent', 'POST', url, { message: 'x'.repeat(2001) })).status).toBe(400);
    expect((await call(a, 'agent', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'delete' })).status).toBe(400);
    // A first message that goes straight to the team keeps every check.
    const start = { message: `Straight to the team ${SECRET}`, handoff: { topic: 'broken' } };
    const anonStart = await callRoute(list.POST, new Request('https://crm.tenancy.test/api/support/conversations', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(start) }));
    expect(anonStart.status).toBe(401);
    expect((await call(a, 'agent', 'POST', '/api/support/conversations', start, { omitCsrf: true })).status).toBe(403);
    expect((await call(a, 'agent', 'POST', '/api/support/conversations', start, { origin: 'https://evil.example' })).status).toBe(403);
    expect(await fixtureOwnerPool().query('SELECT 1 FROM support_messages WHERE account_id=$1 AND body=$2', [a.accountId, start.message])
      .then((r) => r.rowCount)).toBe(0);
  });

  it('refuses staff and system messages to the app role, and never lets it read staff_ref or staff_email', async () => {
    const app = new pg.Client({ connectionString: databases!.app });
    await app.connect();
    try {
      const denied = expect.objectContaining({ code: '42501' });
      // As the thread's author, in a workspace transaction of its own for each refused statement.
      const asAuthor = async (sql: string, values: unknown[]) => {
        await app.query('BEGIN');
        try {
          await app.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true), set_config('app.account_role', 'agent', true)",
            [a.accountId, a.users.agent.userId]);
          return await app.query(sql, values);
        } finally {
          await app.query('ROLLBACK');
        }
      };
      await expect(asAuthor("INSERT INTO support_messages(account_id,conversation_id,author,body) VALUES($1,$2,'system','fake')",
        [a.accountId, agentThread])).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23514)$/) });
      await expect(asAuthor("INSERT INTO support_messages(account_id,conversation_id,author,staff_ref,staff_name,body) VALUES($1,$2,'staff','x','X','fake')",
        [a.accountId, agentThread])).rejects.toEqual(denied);
      await expect(asAuthor('SELECT staff_email FROM support_messages WHERE conversation_id=$1', [agentThread])).rejects.toEqual(denied);
      await expect(asAuthor('SELECT staff_ref FROM support_messages WHERE conversation_id=$1', [agentThread])).rejects.toEqual(denied);
      await expect(asAuthor('UPDATE support_conversations SET staff_seen_at=now() WHERE id=$1', [agentThread])).rejects.toEqual(denied);
      await expect(asAuthor("UPDATE support_conversations SET ticket_status='solved' WHERE id=$1", [agentThread])).rejects.toEqual(denied);
      await expect(asAuthor("INSERT INTO support_link_receipts(event_id) VALUES($1)", [randomUUID()])).rejects.toEqual(denied);
      await expect(asAuthor('SELECT count(*) FROM support_link_outbox', [])).rejects.toEqual(denied);
    } finally {
      await app.end();
    }
    if (platformUrl) {
      const platform = new pg.Client({ connectionString: platformUrl });
      await platform.connect();
      try {
        for (const table of ['support_conversations', 'support_messages', 'support_attachments', 'support_drafts'])
          await expect(platform.query(`SELECT count(*) FROM ${table}`), table).rejects.toMatchObject({ code: '42501' });
      } finally {
        await platform.end();
      }
    }
  });

  it('hands off with a topic; a staff reply shows a first name only and is unread until seen', async () => {
    const handoff = await call(a, 'agent', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'handoff', topic: 'broken' });
    expect(handoff.status).toBe(200);
    expect(handoff.json.thread!.conversation).toMatchObject({ status: 'open', handedOff: true, topic: 'broken' });
    expect(handoff.json.thread!.messages.at(-1)).toMatchObject({ author: 'khaga', notice: 'handed_off' });

    // Khaga stays quiet once the team has the thread.
    const calls = khaga.calls;
    await call(a, 'agent', 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'Still waiting' });
    expect(khaga.calls).toBe(calls);

    await staffReply(a.accountId, agentThread, `Staff answer ${tag}`);
    expect((await call(a, 'agent', 'GET', '/api/support/unread')).json.unread).toBe(1);
    const member = await call(a, 'agent', 'GET', `/api/support/conversations/${agentThread}`);
    expect(member.json.messages!.at(-1)).toMatchObject({ author: 'staff', staffName: 'Asha', body: `Staff answer ${tag}` });
    const text = JSON.stringify(member.json) + JSON.stringify((await call(a, 'owner', 'GET', '/api/support/conversations')).json);
    expect(text).not.toContain(STAFF_EMAIL);
    expect(text).not.toContain(STAFF_REF);
    // Owners reading the thread do not clear the author's dot.
    await call(a, 'owner', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'seen' });
    expect((await call(a, 'agent', 'GET', '/api/support/unread')).json.unread).toBe(1);
    await call(a, 'agent', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'seen' });
    expect((await call(a, 'agent', 'GET', '/api/support/unread')).json.unread).toBe(0);
  });

  it('[R5] hands off a thread whose Khaga answer never arrived', async () => {
    // The member's message committed, then the request died before Khaga answered.
    const stuck = (await fixtureOwnerPool().query<{ id: string }>(
      "INSERT INTO support_conversations(account_id,user_id,subject) VALUES($1,$2,'Stuck') RETURNING id", [a.accountId, a.users.agent.userId])).rows[0].id;
    await fixtureOwnerPool().query("INSERT INTO support_messages(account_id,conversation_id,author,user_id,body) VALUES($1,$2,'member',$3,'Help?')",
      [a.accountId, stuck, a.users.agent.userId]);
    const handoff = await call(a, 'agent', 'PATCH', `/api/support/conversations/${stuck}`, { action: 'handoff' });
    expect(handoff.status).toBe(200);
    expect(handoff.json.thread!.conversation).toMatchObject({ status: 'open', handedOff: true });
  });

  it('rates a solved thread once, and only the author', async () => {
    const url = `/api/support/conversations/${agentThread}/csat`;
    expect((await call(a, 'agent', 'POST', url, { rating: 'good' })).json.code).toBe('csat_not_open');
    await fixtureOwnerPool().query("UPDATE support_conversations SET ticket_status='solved' WHERE id=$1", [agentThread]);
    expect((await call(a, 'agent', 'POST', url, { rating: 'great' })).status).toBe(400);
    const rated = await call(a, 'agent', 'POST', url, { rating: 'good', comment: 'Quick and clear' });
    expect(rated.status).toBe(200);
    expect(rated.json.thread!.conversation).toMatchObject({ csat: 'good' });
    expect((await call(a, 'agent', 'POST', url, { rating: 'bad' }))).toMatchObject({ status: 409, json: { code: 'csat_exists' } });
    const row = await fixtureOwnerPool().query('SELECT csat, csat_comment FROM support_conversations WHERE id=$1', [agentThread]);
    expect(row.rows[0]).toEqual({ csat: 'good', csat_comment: 'Quick and clear' });
    // A Khaga-only thread (never handed off) is not a ticket to rate.
    const own = await call(a, 'agent', 'POST', '/api/support/conversations', { message: 'Quick question' });
    await call(a, 'agent', 'PATCH', `/api/support/conversations/${own.json.id}`, { action: 'resolve' });
    expect((await call(a, 'agent', 'POST', `/api/support/conversations/${own.json.id}/csat`, { rating: 'good' })).json.code).toBe('csat_not_open');
  });

  const threadsOf = (t: TenantFixture, role: FixtureRole) => fixtureOwnerPool()
    .query<{ n: number }>('SELECT count(*)::int AS n FROM support_conversations WHERE account_id=$1 AND user_id=$2', [t.accountId, t.users[role].userId])
    .then((r) => r.rows[0].n);
  const events = (conversationId: string) => fixtureOwnerPool()
    .query<{ kind: string }>('SELECT kind FROM support_link_outbox WHERE conversation_id=$1 ORDER BY seq', [conversationId]).then((r) => r.rows.map((x) => x.kind));
  const draftOf = (t: TenantFixture, role: FixtureRole, kind: string) => fixtureOwnerPool().query<{ id: string }>(
    `INSERT INTO support_drafts(account_id,user_id,path,selector,element,note,details) VALUES($1,$2,'/contacts','main','{"tag":"main"}',$3,$4)
     RETURNING id::text`, [t.accountId, t.users[role].userId, `Note ${tag}`, JSON.stringify({ report: { kind, did: null, expected: null, happened: null } })])
    .then((r) => r.rows[0].id);

  it('starts a thread straight with the team when the first message carries handoff, once on a retry', async () => {
    const calls = khaga.calls;
    const clientRef = randomUUID();
    const body = { message: `The table is empty ${SECRET}`, clientRef, handoff: { topic: 'broken', page: { path: '/contacts?q=x#row', viewport: '1440x900' } } };
    const first = await call(a, 'admin', 'POST', '/api/support/conversations', body);
    expect(first.status).toBe(201);
    const id = String(first.json.id);
    expect(first.json.thread!.conversation).toMatchObject({ status: 'open', handedOff: true, topic: 'broken', own: true });
    expect(first.json.thread!.messages.map((m) => [m.author, m.notice])).toEqual([['member', null], ['khaga', 'handed_off']]);
    expect(khaga.calls).toBe(calls);
    expect(await events(id)).toEqual(['ticket.created']);

    // The answer was lost and the browser sends again: same thread, nothing new.
    const retry = await call(a, 'admin', 'POST', '/api/support/conversations', body);
    expect(retry.status).toBe(200);
    expect(retry.json.id).toBe(id);
    expect(retry.json.thread!.messages).toHaveLength(2);
    expect(await events(id)).toEqual(['ticket.created']);
    expect(khaga.calls).toBe(calls);
  });

  it('finishes the hand-off on a retry when the process died between the two steps', async () => {
    // The member's message committed with its clientRef; the hand-off never ran.
    const clientRef = randomUUID();
    const user = a.users.admin.userId;
    const stuck = (await fixtureOwnerPool().query<{ id: string }>(
      "INSERT INTO support_conversations(account_id,user_id,subject) VALUES($1,$2,'Half sent') RETURNING id", [a.accountId, user])).rows[0].id;
    await fixtureOwnerPool().query("INSERT INTO support_messages(account_id,conversation_id,author,user_id,body,client_ref) VALUES($1,$2,'member',$3,'Half sent',$4)",
      [a.accountId, stuck, user, clientRef]);
    const calls = khaga.calls;
    const body = { message: 'Half sent', clientRef, handoff: { topic: 'idea' } };
    const retry = await call(a, 'admin', 'POST', '/api/support/conversations', body);
    expect(retry.status).toBe(200);
    expect(retry.json.id).toBe(stuck);
    expect(retry.json.thread!.conversation).toMatchObject({ status: 'open', handedOff: true, topic: 'idea' });
    expect(retry.json.thread!.messages.map((m) => m.notice)).toEqual([null, 'handed_off']);
    // Once more: nothing changes and nothing is queued again.
    await call(a, 'admin', 'POST', '/api/support/conversations', body);
    expect(await events(stuck)).toEqual(['ticket.created']);
    const notices = await fixtureOwnerPool().query("SELECT count(*)::int AS n FROM support_messages WHERE conversation_id=$1 AND notice='handed_off'", [stuck]);
    expect(notices.rows[0].n).toBe(1);
    expect(khaga.calls).toBe(calls);
  });

  it("refuses another member's or another workspace's notes with handoff, and writes nothing", async () => {
    const before = await threadsOf(a, 'admin');
    const outbox = () => fixtureOwnerPool().query<{ n: number }>('SELECT count(*)::int AS n FROM support_link_outbox WHERE account_id=$1', [a.accountId])
      .then((r) => r.rows[0].n);
    const queued = await outbox();
    const teammate = await draftOf(a, 'agent', 'bug');
    const elsewhere = await draftOf(b, 'admin', 'bug');
    for (const draftId of [teammate, elsewhere]) {
      const refused = await call(a, 'admin', 'POST', '/api/support/conversations',
        { message: `Borrowed ${tag}`, draftIds: [draftId], handoff: { topic: 'broken' } });
      expect(refused).toMatchObject({ status: 400, json: { code: 'invalid' } });
    }
    expect(await threadsOf(a, 'admin')).toBe(before);
    expect(await outbox()).toBe(queued);
    expect(await fixtureOwnerPool().query('SELECT 1 FROM support_messages WHERE body=$1', [`Borrowed ${tag}`]).then((r) => r.rowCount)).toBe(0);
    expect(await fixtureOwnerPool().query('SELECT count(*)::int AS n FROM support_drafts WHERE id = ANY($1::uuid[])', [[teammate, elsewhere]])
      .then((r) => r.rows[0].n)).toBe(2);

    // The member's own note goes; the other workspace cannot read the ticket.
    const own = await draftOf(a, 'admin', 'idea');
    const sent = await call(a, 'admin', 'POST', '/api/support/conversations', { message: `Own note ${tag}`, draftIds: [own], handoff: { topic: 'idea' } });
    expect(sent.status).toBe(201);
    expect(sent.json.thread!.messages[0].annotations).toEqual([expect.objectContaining({ id: own, report: expect.objectContaining({ kind: 'idea' }) })]);
    for (const role of ['owner', 'admin', 'agent'] as const) {
      expect((await call(b, role, 'GET', `/api/support/conversations/${sent.json.id}`)).status).toBe(404);
    }
    await fixtureOwnerPool().query('DELETE FROM support_drafts WHERE id = ANY($1::uuid[])', [[teammate, elsewhere]]);
  });

  it('takes handoff on a first message only, and refuses any other shape', async () => {
    const before = await threadsOf(a, 'admin');
    for (const handoff of [{ topic: 'refund' }, {}, { topic: 'broken', extra: 1 }, 'broken', ['broken'], { topic: 'broken', page: 'x' }]) {
      const bad = await call(a, 'admin', 'POST', '/api/support/conversations', { message: 'Bad hand-off', handoff });
      expect(bad, JSON.stringify(handoff)).toMatchObject({ status: 400, json: { code: 'invalid' } });
    }
    expect(await threadsOf(a, 'admin')).toBe(before);
    const own = await call(a, 'admin', 'POST', '/api/support/conversations', { message: `Plain chat ${tag}` });
    const url = `/api/support/conversations/${own.json.id}/messages`;
    expect((await call(a, 'admin', 'POST', url, { message: 'Next', handoff: { topic: 'broken' } })).status).toBe(400);
    expect((await call(a, 'admin', 'GET', `/api/support/conversations/${own.json.id}`)).json.conversation).toMatchObject({ status: 'bot', handedOff: false });
  });

  it('never stores the member text outside the support tables', async () => {
    const audit = await fixtureOwnerPool().query('SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND metadata::text LIKE $2',
      [a.accountId, `%${tag}%`]);
    expect(audit.rows[0].n).toBe(0);
  });
});
