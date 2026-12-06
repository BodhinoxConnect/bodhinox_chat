/// <reference types="vite/client" />
// Khaga Support (migration 20270117000000_khaga_support) on PostgreSQL, through the real member routes:
// a member sees only their own threads (owners and admins read their teammates' but cannot write in
// them), another workspace's thread is not found, writes need a session, the Origin and the CSRF
// header, a retried clientRef stores one message, and the database refuses staff messages from the
// app role. The platform role reaches the threads only through the crm_platform_support_* functions:
// staff reply, the member sees it unread, and the audit keeps no message text. Khaga is mocked.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import * as unread from '@/app/api/support/unread/route';
import { platformSupportInbox, platformSupportReply, platformSupportSetStatus, platformSupportThread, platformSupportWaiting } from '@/lib/platform/support-inbox';

const databases = fixtureDatabaseUrls();
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
const tag = randomUUID().slice(0, 8);
const staff = `support-${tag}@bodhinox.test`;
const SECRET = `card 4111 ${tag}`;

type Thread = { conversation: Record<string, unknown>; messages: Record<string, unknown>[] };
type Json = Record<string, unknown> & Partial<Thread> & { thread?: Thread };
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(t: TenantFixture, role: FixtureRole, method: string, url: string, body?: unknown,
  opts: { omitCsrf?: boolean; origin?: string } = {}): Promise<{ status: number; json: Json }> {
  const id = /conversations\/([^/]+)/.exec(url)?.[1];
  const handler = (url.endsWith('/messages') ? messages.POST
    : url === '/api/support/unread' ? unread.GET
      : (id ? one : list)[method as 'GET' & 'PATCH' & 'POST']) as unknown as Handler;
  const response = await callRoute<Record<string, string>>(handler, await signedRequest(t.users[role], method, url, body, opts), id ? { id } : {});
  return { status: response.status, json: (await response.json()) as Json };
}

describe.skipIf(!databases || !platformUrl)('Khaga Support on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  let agentThread = '';

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'support' });
    ({ a, b } = pair);
  }, 60000);
  afterAll(async () => {
    // The platform audit log is append-only: its rows stay (tagged with this run's staff email).
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('starts a thread with Khaga, and a retried first send stores it once', async () => {
    const clientRef = randomUUID();
    const first = await call(a, 'agent', 'POST', '/api/support/conversations', { message: `How do I connect WhatsApp? ${SECRET}`, clientRef,
      annotations: [{ path: '/inbox', element: 'button “Send”', note: 'Nothing happens', selector: 'main > button' }] });
    expect(first.status).toBe(201);
    agentThread = String(first.json.id);
    expect(first.json.thread!.conversation).toMatchObject({ status: 'bot', own: true });
    expect(first.json.thread!.messages.map((m) => m.author)).toEqual(['member', 'khaga']);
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

  it('shows a member only their own threads; owners and admins read them but cannot write', async () => {
    // Writing locks the row, which the database allows on the author's own rows only: a teammate's thread is not found.
    expect((await call(a, 'viewer', 'GET', `/api/support/conversations/${agentThread}`)).status).toBe(404);
    expect((await call(a, 'viewer', 'GET', '/api/support/conversations')).json.conversations).toEqual([]);
    for (const role of ['owner', 'admin'] as const) {
      const read = await call(a, role, 'GET', `/api/support/conversations/${agentThread}`);
      expect(read.status).toBe(200);
      expect(read.json.conversation).toMatchObject({ own: false, unread: false });
      expect((await call(a, role, 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'Taken over' })).status).toBe(404);
      expect((await call(a, role, 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'resolve' })).status).toBe(404);
    }
    // A viewer can still ask for help in their own thread.
    expect((await call(a, 'viewer', 'POST', '/api/support/conversations', { message: 'Where are broadcasts?' })).status).toBe(201);
  });

  it('keeps threads inside the workspace', async () => {
    for (const role of ['owner', 'admin', 'agent'] as const) {
      expect((await call(b, role, 'GET', `/api/support/conversations/${agentThread}`)).status).toBe(404);
      expect((await call(b, role, 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'x' })).status).toBe(404);
      expect((await call(b, role, 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'handoff' })).status).toBe(404);
      expect(JSON.stringify((await call(b, role, 'GET', '/api/support/conversations')).json)).not.toContain(agentThread);
    }
  });

  it('needs a session, the Origin and the CSRF header for writes', async () => {
    const anon = await callRoute(list.GET, new Request('https://crm.tenancy.test/api/support/conversations'));
    expect(anon.status).toBe(401);
    const url = `/api/support/conversations/${agentThread}/messages`;
    expect((await call(a, 'agent', 'POST', url, { message: 'x' }, { omitCsrf: true })).status).toBe(403);
    expect((await call(a, 'agent', 'POST', url, { message: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(a, 'agent', 'POST', url, { message: 'x', extra: 1 })).status).toBe(400);
    expect((await call(a, 'agent', 'POST', url, { message: 'x'.repeat(2001) })).status).toBe(400);
    expect((await call(a, 'agent', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'delete' })).status).toBe(400);
  });

  it('refuses staff messages and console functions to the app role, and table access to the platform role', async () => {
    const app = new pg.Client({ connectionString: databases!.app });
    const platform = new pg.Client({ connectionString: platformUrl });
    await Promise.all([app.connect(), platform.connect()]);
    try {
      const denied = expect.objectContaining({ code: '42501' });
      await expect(platform.query('SELECT count(*) FROM support_conversations')).rejects.toEqual(denied);
      await expect(platform.query('SELECT count(*) FROM support_messages')).rejects.toEqual(denied);
      await expect(app.query("SELECT * FROM crm_platform_support_inbox('all', NULL, 10)")).rejects.toEqual(denied);
      await expect(app.query("SELECT crm_platform_support_reply($1::uuid, 'x@y.test', 'hi')", [agentThread])).rejects.toEqual(denied);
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
      await expect(asAuthor("INSERT INTO support_messages(account_id,conversation_id,author,staff_email,body) VALUES($1,$2,'staff','x@y.test','fake')",
        [a.accountId, agentThread])).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23514)$/) });
      await expect(asAuthor('UPDATE support_conversations SET staff_seen_at=now() WHERE id=$1', [agentThread])).rejects.toEqual(denied);
    } finally {
      await Promise.all([app.end(), platform.end()]);
    }
  });

  it('hands off to staff, who reply and resolve; the member sees the reply unread and can reopen', async () => {
    expect((await platformSupportInbox('waiting', null)).map((r) => r.id)).not.toContain(agentThread);
    const handoff = await call(a, 'agent', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'handoff' });
    expect(handoff.status).toBe(200);
    expect(handoff.json.thread!.conversation).toMatchObject({ status: 'open', handedOff: true });
    expect(handoff.json.thread!.messages.at(-1)).toMatchObject({ author: 'khaga', notice: 'handed_off' });

    const row = (await platformSupportInbox('waiting', null)).find((r) => r.id === agentThread);
    expect(row).toMatchObject({ accountId: a.accountId });
    expect(await platformSupportWaiting()).toBeGreaterThan(0);
    const thread = await platformSupportThread(agentThread);
    expect(thread.messages.find((m) => m.author === 'member')?.annotations?.[0]).toMatchObject({ path: '/inbox' });

    // Khaga stays quiet once the team has the thread.
    const calls = khaga.calls;
    await call(a, 'agent', 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'Still waiting' });
    expect(khaga.calls).toBe(calls);

    await platformSupportReply(agentThread, staff, `Staff answer ${tag}`);
    expect((await call(a, 'agent', 'GET', '/api/support/unread')).json.unread).toBe(1);
    const member = await call(a, 'agent', 'GET', `/api/support/conversations/${agentThread}`);
    expect(member.json.messages!.at(-1)).toMatchObject({ author: 'staff', body: `Staff answer ${tag}` });
    expect(JSON.stringify(member.json)).not.toContain(staff);
    // Owners reading the thread do not clear the author's dot.
    await call(a, 'owner', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'seen' });
    expect((await call(a, 'agent', 'GET', '/api/support/unread')).json.unread).toBe(1);
    await call(a, 'agent', 'PATCH', `/api/support/conversations/${agentThread}`, { action: 'seen' });
    expect((await call(a, 'agent', 'GET', '/api/support/unread')).json.unread).toBe(0);

    await platformSupportSetStatus(agentThread, staff, 'resolved');
    expect((await call(a, 'agent', 'GET', `/api/support/conversations/${agentThread}`)).json.conversation).toMatchObject({ status: 'resolved' });
    const reopen = await call(a, 'agent', 'POST', `/api/support/conversations/${agentThread}/messages`, { message: 'One more thing' });
    expect(reopen.json.thread!.conversation).toMatchObject({ status: 'open' });

    const audit = (await fixtureOwnerPool().query('SELECT action, target_ref, detail::text AS detail FROM platform_audit_log WHERE admin_email=$1 ORDER BY created_at',
      [staff])).rows;
    expect(audit.map((r) => [r.action, r.target_ref])).toEqual([['support.replied', agentThread], ['support.resolved', agentThread]]);
    for (const r of audit) expect(r.detail).not.toContain('Staff answer');
    await expect(platformSupportReply(randomUUID(), staff, 'x')).rejects.toMatchObject({ status: 404 });
    await expect(platformSupportReply(agentThread, staff, '')).rejects.toMatchObject({ status: 400 });
  });

  it('never stores the member text outside the support tables', async () => {
    const audit = await fixtureOwnerPool().query('SELECT count(*)::int AS n FROM platform_audit_log WHERE detail::text LIKE $1', [`%${tag}%`]);
    expect(audit.rows[0].n).toBe(0);
  });
});
