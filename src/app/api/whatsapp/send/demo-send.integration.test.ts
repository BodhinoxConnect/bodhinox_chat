// The demo workspace's simulated inbox reply on a real PostgreSQL, through the real send route,
// session, membership and CSRF checks: a text reply is stored as one sent agent message (marked
// simulated) and the conversation updated, with no provider call, outbound intent or job; every other
// kind is refused with 'demo_workspace'; a normal workspace takes the normal send path; a
// support-blocked workspace keeps its refusal; another tenant can never reach the demo path; and a
// demo reset removes the simulated replies. Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const meta = vi.hoisted(() => ({
  sendTextMessage: vi.fn(async () => ({ messageId: `wamid.demo-test-${Date.now()}` })),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.never' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.never' })),
  sendLocationMessage: vi.fn(async () => ({ messageId: 'wamid.never' })),
  sendReactionMessage: vi.fn(async () => ({})),
}));
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/meta-api')>()),
  ...meta,
}));

const databases = fixtureDatabaseUrls();
const providerCalls = () => Object.values(meta).reduce((n, spy) => n + spy.mock.calls.length, 0);

describe.skipIf(!databases)('Demo workspace inbox replies on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let POST: (request: Request) => Promise<Response>;
  const q = (sql: string, values: unknown[] = []) => fixtureOwnerPool().query(sql, values);
  const counts = async (account: string) => (await q(`SELECT
      (SELECT count(*)::int FROM messages WHERE account_id=$1) AS messages,
      (SELECT count(*)::int FROM outbound_intents WHERE account_id=$1) AS intents,
      (SELECT count(*)::int FROM jobs WHERE tenant_id=$1) AS jobs`, [account])).rows[0];
  const send = async (user: FixtureUser, body: unknown) => {
    const res = await callRoute(POST, await signedRequest(user, 'POST', '/api/whatsapp/send', body));
    return { status: res.status, json: await res.json() };
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'demosend' });
    await q('UPDATE accounts SET is_demo=true WHERE id=$1', [pair.a.accountId]);
    POST = (await import('./route')).POST;
  });

  afterAll(async () => {
    if (pair) {
      await q('UPDATE accounts SET is_demo=false WHERE id=$1', [pair.a.accountId]);
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('stores a demo text reply as one sent message and updates the conversation, without any provider call, intent or job', async () => {
    const { a } = pair;
    const before = await counts(a.accountId);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const res = await send(a.users.agent, { conversation_id: a.conversationId, message_type: 'text', content_text: 'Demo reply' });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ success: true, message_id: expect.any(String), whatsapp_message_id: null });
      expect(fetchSpy.mock.calls.filter(([url]) => /facebook|instagram/.test(String(url)))).toEqual([]);
      const row = (await q(`SELECT conversation_id, sender_type, sender_id, content_type, content_text, message_id, status,
        interactive_payload FROM messages WHERE id=$1 AND account_id=$2`, [res.json.message_id, a.accountId])).rows[0];
      expect(row).toEqual({ conversation_id: a.conversationId, sender_type: 'agent', sender_id: a.users.agent.userId,
        content_type: 'text', content_text: 'Demo reply', message_id: null, status: 'sent', interactive_payload: { demo_simulated: true } });
      expect((await q('SELECT last_message_text FROM conversations WHERE id=$1', [a.conversationId])).rows[0].last_message_text).toBe('Demo reply');
    } finally {
      fetchSpy.mockRestore();
    }
    expect(await counts(a.accountId)).toEqual({ ...before, messages: before.messages + 1 });
    expect(providerCalls()).toBe(0);
  });

  it.each([
    ['a template', (id: string) => ({ conversation_id: id, message_type: 'template', template_name: 'demosend_tpl_a' })],
    ['an image', (id: string) => ({ conversation_id: id, message_type: 'image', media_url: 'https://example.com/a.png' })],
  ])('refuses %s in the demo workspace with demo_workspace, storing and sending nothing', async (_label, body) => {
    const { a } = pair;
    const before = await counts(a.accountId);
    const res = await send(a.users.agent, body(a.conversationId));
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ code: 'demo_workspace', error: 'This is a demo workspace, so this is not sent.' });
    expect(await counts(a.accountId)).toEqual(before);
    expect(providerCalls()).toBe(0);
  });

  it('with a client_request_id: one stored reply, and a refusal repeated with its code', async () => {
    const { a } = pair;
    const before = await counts(a.accountId);
    const reply = { conversation_id: a.conversationId, message_type: 'text', content_text: 'Demo once', client_request_id: randomUUID() };
    const first = await send(a.users.agent, reply);
    expect(first).toMatchObject({ status: 200, json: { success: true, whatsapp_message_id: null } });
    expect(await send(a.users.agent, reply)).toEqual({ status: 200, json: { success: true, message_id: first.json.message_id, repeated: true } });
    const image = { conversation_id: a.conversationId, message_type: 'image', media_url: 'https://example.com/a.png', client_request_id: randomUUID() };
    for (let i = 0; i < 2; i++) expect(await send(a.users.agent, image)).toMatchObject({ status: 403, json: { code: 'demo_workspace' } });
    expect(await counts(a.accountId)).toEqual({ ...before, messages: before.messages + 1 });
    expect(providerCalls()).toBe(0);
    await fixtureOwnerPool().query('DELETE FROM messages WHERE id=$1', [first.json.message_id]);
  });

  it('keeps tenancy: neither side reaches the other workspace, and only the demo workspace is simulated', async () => {
    const { a, b } = pair;
    const beforeA = await counts(a.accountId), beforeB = await counts(b.accountId);
    // A normal workspace naming the demo conversation takes the normal path and does not find it.
    expect((await send(b.users.agent, { conversation_id: a.conversationId, message_type: 'text', content_text: 'x' })).status).toBe(404);
    // The demo workspace naming another workspace's conversation stores nothing there.
    expect((await send(a.users.agent, { conversation_id: b.conversationId, message_type: 'text', content_text: 'x' })).status).toBe(404);
    expect(await counts(a.accountId)).toEqual(beforeA);
    expect(await counts(b.accountId)).toEqual(beforeB);
    expect(providerCalls()).toBe(0);
  });

  it('sends a normal workspace reply through the provider as before, never marked simulated', async () => {
    const { b } = pair;
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'customer','text','hi again','delivered')",
      [b.accountId, b.conversationId]);
    const res = await send(b.users.agent, { conversation_id: b.conversationId, message_type: 'text', content_text: 'Real reply' });
    expect(res.status).toBe(200);
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
    const row = (await q('SELECT message_id, interactive_payload FROM messages WHERE id=$1', [res.json.message_id])).rows[0];
    expect(row.message_id).toMatch(/^wamid\.demo-test-/);
    expect(row.interactive_payload).toBeNull();
    meta.sendTextMessage.mockClear();
  });

  it('keeps the support block refusal for a workspace that is not the demo workspace', async () => {
    const { b } = pair;
    await q("INSERT INTO account_lifecycle(account_id,status,block_manual) VALUES($1,'active',true)", [b.accountId]);
    try {
      const before = await counts(b.accountId);
      const res = await send(b.users.agent, { conversation_id: b.conversationId, message_type: 'text', content_text: 'Blocked' });
      expect(res.status).toBe(403);
      expect(res.json.code).toBe('workspace_manual_blocked');
      expect(await counts(b.accountId)).toEqual(before);
      expect(providerCalls()).toBe(0);
    } finally {
      await q('DELETE FROM account_lifecycle WHERE account_id=$1', [b.accountId]);
    }
  });

  it('a demo reset removes the simulated replies and leaves every other message', async () => {
    const { a, b } = pair;
    const { runDemoSeed } = await import('@/lib/platform/demo');
    const simulated = async (account: string) => Number((await q(
      `SELECT count(*)::int AS n FROM messages WHERE account_id=$1 AND interactive_payload @> '{"demo_simulated":true}'`, [account])).rows[0].n);
    expect(await simulated(a.accountId)).toBe(1);
    const bMessages = (await counts(b.accountId)).messages;
    expect(await runDemoSeed(a.accountId, { mode: 'reset', by: 'ops@bodhinox.test' })).toBe('reset');
    expect(await simulated(a.accountId)).toBe(0);
    expect((await q('SELECT count(*)::int AS n FROM messages WHERE id=$1', [a.messageId])).rows[0].n).toBe(1);
    expect((await counts(b.accountId)).messages).toBe(bMessages);
  });
});
