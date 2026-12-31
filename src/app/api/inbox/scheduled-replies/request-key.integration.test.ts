// client_request_id on POST /api/inbox/scheduled-replies ("Send later") on a real PostgreSQL, through the real route,
// session and row security: one id makes one reply, and a repeat gets that row as it is now. Meta's HTTP is faked.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runScheduledReplies, SCHEDULED_REPLY_WRITE_LIMIT, updateScheduledReply } from '@/lib/inbox/scheduled-replies';
import { sendRequestHash } from '@/lib/inbox/send-requests';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const PATH = '/api/inbox/scheduled-replies';
const inHours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();

describe.skipIf(!fixtureDatabaseUrls())('client_request_id on Send later, on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const save = async (user: FixtureUser, body: unknown) => {
    const { POST } = await import('./route');
    const request = await signedRequest(user, 'POST', PATH, body);
    setRouteHeader(request.headers, PATH); // As the proxy does: a custom role is read for this address.
    const response = await callRoute(POST, request);
    return { status: response.status, json: await response.json() };
  };
  const later = (over: Record<string, unknown> = {}) => ({ conversation_id: pair.a.conversationId, content: 'See you soon', send_at: inHours(3),
    client_request_id: randomUUID() as string | undefined, ...over });
  const rows = async (accountId: string) => (await q('SELECT count(*)::int AS n FROM scheduled_replies WHERE account_id=$1', [accountId]))[0].n as number;

  beforeAll(async () => { pair = await createTenantPair({ label: 'later-key' }); }, 120_000);
  beforeEach(() => q('DELETE FROM auth_rate_limits'));
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('equal requests at the same time make one reply', async () => {
    const { accountId, users } = pair.a, before = await rows(accountId), body = later();
    const all = await Promise.all(Array.from({ length: 4 }, () => save(users.agent, body)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(all.map((r) => r.json.scheduled_reply.id)).size).toBe(1);
    for (const r of all) expect(r.json).toEqual({ scheduled_reply: all[0].json.scheduled_reply, ...(r.status === 200 ? { repeated: true } : {}) });
    expect(await rows(accountId)).toBe(before + 1);
    // The hash stays on the server.
    expect(JSON.stringify(all)).not.toContain('client_request');
  });

  // Both requests are past the first look before either row is there: the unique index decides.
  it.each([['commits', 'COMMIT', 200], ['fails', 'ROLLBACK', 201]])('two requests at the same moment, and the other one %s', async (_name, end, status) => {
    const { accountId, conversationId, users: { agent } } = pair.a, body = later(), before = await rows(accountId);
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      const { rows: [{ id }] } = await other.query(`INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at,client_request_id,client_request_hash)
        VALUES($1,$2,'whatsapp',$3,$4,$5,$6,$7) RETURNING id`, [accountId, conversationId, agent.userId, body.content, body.send_at, body.client_request_id, sendRequestHash(body)]);
      const answer = save(agent, body);
      // It really waits for the other row.
      await vi.waitFor(async () => expect((await q(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE '%INSERT INTO scheduled_replies%'`)).length).toBe(1), { timeout: 10_000 });
      await other.query(end);
      const got = await answer;
      expect(got.status).toBe(status);
      expect(got.json.repeated).toBe(status === 200 ? true : undefined);
      expect(got.json.scheduled_reply.id === id).toBe(status === 200);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    expect(await rows(accountId)).toBe(before + 1);
  });

  it('a repeat while the worker claims and sends the reply waits for nothing, makes nothing and sends nothing', async () => {
    const { accountId, users: { agent } } = pair.a, body = later({ content: 'Being sent' });
    const { json: { scheduled_reply: { id } } } = await save(agent, body);
    await q("UPDATE scheduled_replies SET send_at=now()-interval '1 minute' WHERE id=$1", [id]);
    const before = await rows(accountId);
    const repeated = (state: string) => ({ status: 200, json: { repeated: true, scheduled_reply: { id, status: state } } });
    // The worker's claim holds the row.
    const claim = await fixtureOwnerPool().connect();
    try {
      await claim.query('BEGIN');
      await claim.query('SELECT 1 FROM scheduled_replies WHERE id=$1 FOR UPDATE', [id]);
      expect(await save(agent, body)).toMatchObject(repeated('pending'));
    } finally {
      await claim.query('ROLLBACK');
      claim.release();
    }
    // The real worker, stopped in the middle of the provider call.
    let answer = () => {};
    const provider = vi.fn(() => new Promise<Response>((done) => { answer = () => done(Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] })); }));
    vi.stubGlobal('fetch', provider);
    try {
      const run = runScheduledReplies(accountId);
      await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(await save(agent, body)).toMatchObject(repeated('sending'));
      answer();
      await run;
      expect(await save(agent, body)).toMatchObject(repeated('sent'));
      await runScheduledReplies(accountId);
      expect(provider).toHaveBeenCalledTimes(1);
    } finally {
      answer();
      vi.unstubAllGlobals();
    }
    expect(await rows(accountId)).toBe(before);
    expect((await q("SELECT count(*)::int AS n FROM messages WHERE account_id=$1 AND content_text='Being sent'", [accountId]))[0].n).toBe(1);
  });

  it('a repeat gets the reply as it is now: edited, past its time, over the limit and with replies blocked', async () => {
    const { accountId, users: { agent } } = pair.a, body = later();
    const { json: { scheduled_reply: { id } } } = await save(agent, body);
    await updateScheduledReply(agent.context, id, { kind: 'edit', content: 'See you at five' });
    await q("UPDATE scheduled_replies SET send_at=now()-interval '1 hour' WHERE id=$1", [id]);
    const before = await rows(accountId);
    const past = { ...body, send_at: inHours(-1) };
    expect(await save(agent, body)).toMatchObject({ status: 200, json: { repeated: true, scheduled_reply: { id, content: 'See you at five', status: 'pending' } } });

    await q("UPDATE scheduled_replies SET status='cancelled' WHERE id=$1", [id]);
    for (let i = 0; i < SCHEDULED_REPLY_WRITE_LIMIT.limit; i++) await save(agent, later({ client_request_id: undefined, content: '' }));
    await q("INSERT INTO account_lifecycle(account_id,status,block_manual) VALUES($1,'active',true)", [accountId]);
    try {
      expect((await save(agent, later())).status).toBe(429);
      expect(await save(agent, body)).toMatchObject({ status: 200, json: { repeated: true, scheduled_reply: { id, status: 'cancelled' } } });
      // Another body is told apart before its own time is looked at.
      expect(await save(agent, past)).toMatchObject({ status: 409, json: { code: 'request_id_reused' } });
    } finally {
      await q('DELETE FROM account_lifecycle WHERE account_id=$1', [accountId]);
    }
    expect(await rows(accountId)).toBe(before);
  });

  it('refuses a used id with another text, time or chat; the order of the fields does not matter', async () => {
    const { accountId, users: { agent } } = pair.a, body = later();
    const first = await save(agent, body), before = await rows(accountId);
    for (const over of [{ content: 'Other words' }, { send_at: inHours(5) }, { conversation_id: randomUUID() }])
      expect(await save(agent, { ...body, ...over })).toEqual({ status: 409, json: { error: 'request_id_reused', code: 'request_id_reused' } });
    const turned = Object.fromEntries(Object.entries({ ...body, client_request_id: body.client_request_id!.toUpperCase() }).reverse());
    expect(await save(agent, turned)).toEqual({ status: 200, json: { ...first.json, repeated: true } });
    expect(await rows(accountId)).toBe(before);
  });

  it('a refusal stores nothing and leaves the id free; an id that is no UUID is refused', async () => {
    const { accountId, users } = pair.a, before = await rows(accountId), { client_request_id } = later();
    expect(await save(users.agent, later({ client_request_id, send_at: inHours(-1) }))).toMatchObject({ status: 400, json: { code: 'past' } });
    expect(await save(users.agent, later({ client_request_id, send_at: inHours(31 * 24) }))).toMatchObject({ status: 400, json: { code: 'tooFarWhatsapp' } });
    expect(await save(users.agent, later({ client_request_id, conversation_id: pair.b.conversationId }))).toMatchObject({ status: 404, json: { code: 'notFound' } });
    for (const id of ['abc', '', 7]) expect(await save(users.agent, later({ client_request_id: id }))).toMatchObject({ status: 400, json: { code: 'invalid_request' } });
    expect(await rows(accountId)).toBe(before);
    expect((await save(users.agent, later({ client_request_id }))).status).toBe(201);
  });

  it('[TEN-01] the same id from another member or another workspace is its own request, and a viewer gets none', async () => {
    const body = later();
    const first = await save(pair.a.users.agent, body);
    const colleague = await save(pair.a.users.admin, body);
    const elsewhere = await save(pair.b.users.agent, { ...body, conversation_id: pair.b.conversationId });
    expect([first.status, colleague.status, elsewhere.status]).toEqual([201, 201, 201]);
    expect(new Set([first, colleague, elsewhere].map((r) => r.json.scheduled_reply.id)).size).toBe(3);
    expect((await save(pair.a.users.viewer, body)).status).toBe(403);
  });

  it('a repeat for a chat the member can no longer see is unclear, never "not found", and says nothing of the chat', async () => {
    const { accountId, conversationId, users: { agent, admin } } = pair.a, body = later();
    expect((await save(agent, body)).status).toBe(201);
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [conversationId, admin.userId]);
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [accountId]);
    const before = await rows(accountId);
    try {
      expect(await save(agent, body)).toEqual({ status: 409, json: { error: 'send_uncertain', code: 'send_uncertain' } });
      // Another body or a new id: as for any chat out of sight.
      expect(await save(agent, { ...body, content: 'Other words' })).toMatchObject({ status: 409, json: { code: 'request_id_reused' } });
      expect(await save(agent, later())).toMatchObject({ status: 404, json: { code: 'notFound' } });
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [accountId]);
      await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [conversationId]);
    }
    expect(await rows(accountId)).toBe(before);
  });

  it('judges a custom role by its level in chats, for a new id and for a repeat', async () => {
    const { accountId, users: { agent } } = pair.a, body = later();
    const [{ id }] = await q("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Later test','admin') RETURNING id", [accountId]);
    const access = async (levels: Record<string, string>) => {
      await q('UPDATE account_roles SET access=$2 WHERE id=$1', [id, levels]);
      clearSessionCacheForTests();
    };
    await q('UPDATE account_memberships SET custom_role_id=$3 WHERE account_id=$1 AND user_id=$2', [accountId, agent.userId, id]);
    try {
      await access({ chats: 'agent', channels: 'none' });
      expect((await save(agent, body)).status).toBe(201);
      expect((await save(agent, body)).status).toBe(200);
      for (const level of ['viewer', 'none']) {
        await access({ chats: level, channels: 'admin' });
        for (const b of [body, later()]) expect((await save(agent, b)).status, level).toBe(403);
      }
    } finally {
      await q('UPDATE account_memberships SET custom_role_id=NULL WHERE account_id=$1 AND user_id=$2', [accountId, agent.userId]);
      await q('DELETE FROM account_roles WHERE id=$1', [id]);
      clearSessionCacheForTests();
    }
  });

  it('a repeating reply is made once too, also with its id at the same moment', async () => {
    vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', 'true');
    const { accountId, users: { agent } } = pair.a, before = await rows(accountId);
    const until = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const body = later({ content: 'Every day', repeat: { rule: 'daily', until } });
    try {
      const all = await Promise.all(Array.from({ length: 3 }, () => save(agent, body)));
      expect(all.map((r) => r.status).sort()).toEqual([200, 200, 201]);
      expect(await save(agent, body)).toMatchObject({ status: 200, json: { repeated: true, scheduled_reply: { id: all[0].json.scheduled_reply.id } } });
      // Another id: one live repeat for each chat, as without an id.
      expect(await save(agent, { ...body, client_request_id: randomUUID() })).toMatchObject({ status: 409, json: { code: 'repeatExists' } });
      expect(await rows(accountId)).toBe(before + 1);
    } finally {
      vi.unstubAllEnvs();
      await q("UPDATE scheduled_replies SET status='cancelled' WHERE account_id=$1 AND repeat_rule IS NOT NULL", [accountId]);
    }
  });

  it('without an id every request makes its own reply, as before', async () => {
    const { accountId, users: { agent } } = pair.a, before = await rows(accountId);
    const body = later({ client_request_id: undefined });
    for (const b of [body, body, { ...body, client_request_id: null }]) {
      const answer = await save(agent, b);
      expect(answer.status).toBe(201);
      expect(Object.keys(answer.json)).toEqual(['scheduled_reply']);
    }
    expect(await rows(accountId)).toBe(before + 3);
    expect((await q('SELECT count(*)::int AS n FROM scheduled_replies WHERE account_id=$1 AND client_request_id IS NULL AND client_request_hash IS NULL', [accountId]))[0].n)
      .toBeGreaterThanOrEqual(3);
  });
});
