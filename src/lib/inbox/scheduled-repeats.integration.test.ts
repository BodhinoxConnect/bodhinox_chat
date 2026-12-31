// A04 (218) on a real PostgreSQL: pausing and repeating scheduled messages. The routes (sessions, CSRF, RLS), the job, the claims, the
// intents and both senders are real; only the provider's answer is a fake. No message goes out twice or late, a paused one never goes
// out, and whatever ends a repeat tells its maker.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ between: null as null | (() => Promise<unknown>) }));
// Runs between the claim and the sender's last check, for a WhatsApp chat.
vi.mock('@/lib/automations/meta-send', async (original) => {
  const real = await original<typeof import('@/lib/automations/meta-send')>();
  return { ...real, engineSendText: async (...args: Parameters<typeof real.engineSendText>) => { await h.between?.(); return real.engineSendText(...args); } };
});
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));

import { GET as listRoute, POST as createRoute } from '@/app/api/inbox/scheduled-replies/route';
import { PATCH as changeRoute } from '@/app/api/inbox/scheduled-replies/[id]/route';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';
import { listInboxConversations } from '@/lib/inbox/conversation-list';
import { scheduleFollowUpSweeps } from '@/lib/inbox/follow-up-jobs';
import { parseListQuery } from '@/lib/inbox/inbox-filters';
import { handleInboxJob } from '@/lib/inbox/jobs';
import { autoResolveIdle } from '@/lib/inbox/lifecycle';
import { REPEAT_LATE_MS, runScheduledRepeats } from '@/lib/inbox/scheduled-repeats';
import { runScheduledReplies } from '@/lib/inbox/scheduled-replies';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const databases = fixtureDatabaseUrls();
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TEXT = 'secret-words: good morning';
const DAY = 86_400_000;
const day = (offset = 0) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

describe.skipIf(!databases)('[TEN-01][DUR-01] repeated and paused messages (A04 218)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let instagram = '', n = 0;
  const logs: unknown[] = [];
  /** What the provider answers; every call is counted. */
  const provider = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const accepted = async (url: string) => (url.includes('instagram') ? json(200, { recipient_id: '1', message_id: `mid.${randomUUID()}` }) : json(200, { messages: [{ id: `wamid.${randomUUID()}` }] }));

  type Chat = { id: string; contact: string };
  const says = (chat: string, sender: string, age: string) => q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id,created_at)
    VALUES($1,$2,$3,'text','secret-words','delivered',$4,now()-$5::interval)`, [a.accountId, chat, sender, `x.${randomUUID()}`, age]);
  /** An open chat whose customer wrote an hour ago. */
  async function chat(channel = 'whatsapp', age: string | null = '1 hour'): Promise<Chat> {
    const ig = channel === 'instagram', phone = `9196${String(Date.now()).slice(-5)}${100 + ++n}`;
    const contact = (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text', [a.accountId, owner.userId, ig ? '' : phone, 'secret-words customer']))[0].id;
    if (ig) await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [a.accountId, contact, instagram, `7${phone.slice(4)}`]);
    const id = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,status,created_at)
      VALUES($1,$2,$3,$4,$5,$6,'open',now()-interval '3 days') RETURNING id::text`, [a.accountId, owner.userId, contact, channel, ig ? null : a.whatsappConfigId, ig ? instagram : null]))[0].id;
    if (age) await says(id, 'customer', age);
    await q("UPDATE conversations SET lifecycle_state='requesting',status='open',last_message_at=now()-interval '1 hour' WHERE id=$1", [id]);
    return { id, contact };
  }
  /** A repeat made earlier by the agent, whose waiting message is due since `age` (negative: lies ahead). Every time is UTC unless the workspace says otherwise. */
  async function repeat(c: Chat, over: Record<string, unknown> = {}, age = '1 minute'): Promise<string> {
    const at = (await q("SELECT date_trunc('minute',now())-$1::interval AS at", [age]))[0].at as Date;
    const row: Record<string, unknown> = { account_id: a.accountId, conversation_id: c.id, channel: (await q('SELECT channel FROM conversations WHERE id=$1', [c.id]))[0].channel,
      created_by_user_id: agent.userId, content: TEXT, send_at: at, status: 'pending', repeat_rule: 'daily', repeat_until: day(30),
      repeat_local_at: at.toISOString().slice(0, 16).replace('T', ' '), series_id: randomUUID(), skipped_in_row: 0, created_at: new Date(at.getTime() - DAY), ...over };
    const keys = Object.keys(row);
    return (await q(`INSERT INTO scheduled_replies(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id::text`, Object.values(row)))[0].id;
  }
  /** As the worker runs it: in the workspace's job scope. */
  const run = (clock?: () => Date) => withJobScope({ accountId: a.accountId, role: 'owner' }, () => runScheduledRepeats(a.accountId, clock));
  const job = () => withJobScope({ accountId: a.accountId, role: 'owner' }, () => handleInboxJob(a.accountId, 'inbox.scheduled_replies_due', {}));
  const rows = (c: Chat) => q(`SELECT id::text,status,reason_code,send_at,content,skipped_in_row,message_id::text,to_char(repeat_local_at,'YYYY-MM-DD HH24:MI') AS wall,series_id::text
    FROM scheduled_replies WHERE conversation_id=$1 ORDER BY send_at,created_at`, [c.id]);
  const states = async (c: Chat) => (await rows(c)).map((r) => (r.reason_code ? `${r.status}:${r.reason_code}` : r.status));
  const bots = (c: Chat) => q("SELECT id::text,content_text,interactive_payload,status,sender_id FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [c.id]);
  const alerts = (c: Chat) => q(`SELECT user_id::text,title,body,link,conversation_id::text FROM notifications WHERE account_id=$1
    AND dedupe_key IN (SELECT 'repeat-stopped:'||id FROM scheduled_replies WHERE conversation_id=$2)`, [a.accountId, c.id]);
  const settings = (values: Record<string, unknown> = {}) => {
    const row = { timezone: 'UTC', auto_resolve_after_hours: null, agent_visibility: 'all', ...values }, keys = Object.keys(row);
    return q(`INSERT INTO workspace_inbox_settings(account_id,${keys.join(',')}) VALUES($1,${keys.map((_, i) => `$${i + 2}`).join(',')})
      ON CONFLICT(account_id) DO UPDATE SET ${keys.map((k) => `${k}=EXCLUDED.${k}`).join(',')}`, [a.accountId, ...Object.values(row)]);
  };
  const URL_ = '/api/inbox/scheduled-replies';
  const post = async (c: Chat | string, body: Record<string, unknown> = {}, user = agent) => answer(await callRoute(createRoute, await signedRequest(user, 'POST', URL_,
    { conversation_id: typeof c === 'string' ? c : c.id, content: TEXT, send_at: later(2), ...body })));
  const daily = (over: Record<string, unknown> = {}) => ({ repeat: { rule: 'daily', until: day(10), ...over } });
  const patch = async (id: string, body: unknown, user = agent) =>
    answer(await callRoute((request: Request) => changeRoute(request, { params: Promise.resolve({ id }) }), await signedRequest(user, 'PATCH', `${URL_}/${id}`, body)));
  const list = async (c: Chat, user = viewer) => (await answer(await callRoute(listRoute, await signedRequest(user, 'GET', `${URL_}?conversation_id=${c.id}`)))).body.scheduled_replies as Record<string, unknown>[];
  const restore = async () => {
    await q('DELETE FROM account_lifecycle WHERE account_id=$1', [a.accountId]);
    await q("UPDATE whatsapp_config SET status='connected',access_token=$2 WHERE id=$1", [a.whatsappConfigId, encrypt('test-only-token')]);
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent') ON CONFLICT(account_id,user_id) DO UPDATE SET role='agent'", [a.accountId, agent.userId]);
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'repeat' });
    a = pair.a;
    ({ owner, admin, agent, viewer } = a.users);
    await q('UPDATE whatsapp_config SET access_token=$2 WHERE id=$1', [a.whatsappConfigId, encrypt('test-only-token')]);
    instagram = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text`, [a.accountId, `87${String(Date.now()).slice(-9)}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], owner.userId]))[0].id;
  }, 120_000);
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [a.accountId]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ INBOX_SCHEDULE_TOOLS_ENABLED: 'true', INSTAGRAM_ENABLED: 'true', INSTAGRAM_HUMAN_AGENT_ENABLED: 'true', INSTAGRAM_APP_ID: '123456',
      INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(k, v);
    h.between = null;
    provider.mockReset().mockImplementation(accepted);
    vi.stubGlobal('fetch', provider);
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
    await q('DELETE FROM scheduled_replies WHERE account_id=$1', [a.accountId]);
    // The write limit is per member; the many small requests here are not what it is for.
    await q('DELETE FROM auth_rate_limits');
    await settings();
  });
  afterEach(async () => {
    expect(JSON.stringify(logs)).not.toContain('secret-words');
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('the routes', () => {
    it('take and answer what they did before while the switch is off', async () => {
      vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', '');
      const c = await chat();
      const made = await post(c, daily());
      expect(made.status).toBe(201);
      expect(Object.keys(made.body.scheduled_reply).sort()).toEqual(['attempts', 'channel', 'content', 'conversation_id', 'created_at', 'created_by_user_id', 'id', 'message_id', 'reason_code', 'send_at', 'sent_at', 'status', 'updated_at']);
      expect((await q('SELECT repeat_rule,series_id FROM scheduled_replies WHERE id=$1', [made.body.scheduled_reply.id]))[0]).toEqual({ repeat_rule: null, series_id: null });
      expect(await patch(made.body.scheduled_reply.id, { status: 'paused' })).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
      const features = async () => (await listInboxConversations(owner.context as never, parseListQuery(new URLSearchParams()), { limit: 1 })).features ?? {};
      expect(await features()).not.toHaveProperty('schedule_tools');
      // A paused one and a repeat of before: the first is not listed, the second only cancelled.
      await q("UPDATE scheduled_replies SET status='paused' WHERE id=$1", [made.body.scheduled_reply.id]);
      const waits = await repeat(c, {}, '-3 hours');
      expect((await list(c)).map((r) => r.id)).toEqual([waits]);
      expect(await patch(waits, { content: 'other' })).toMatchObject({ status: 409, body: { code: 'notPending' } });
      expect(await patch(waits, { status: 'cancelled' })).toMatchObject({ status: 200 });
      vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', 'true');
      expect(await features()).toMatchObject({ schedule_tools: true });
      expect(await list(c)).toMatchObject([{ status: 'paused', repeat: null }]);
    });

    it('make a repeat whose first message is the chosen time, one for each chat', async () => {
      const c = await chat();
      const made = await post(c, { send_at: '2099-01-01T00:00:00Z', ...daily() });
      expect(made).toMatchObject({ status: 400, body: { code: 'tooFarWhatsapp' } });
      const ok = await post(c, daily());
      expect(ok).toMatchObject({ status: 201, body: { scheduled_reply: { status: 'pending', repeat: { rule: 'daily', until: day(10), skipped_in_row: 0, series_id: expect.any(String) } } } });
      expect(await post(c, daily(), admin)).toMatchObject({ status: 409, body: { code: 'repeatExists' } });
      // Single ones still fit beside it, and two members at once make one.
      expect(await post(c)).toMatchObject({ status: 201, body: { scheduled_reply: { repeat: null } } });
      const other = await chat();
      const both = await Promise.all([post(other, daily()), post(other, daily(), admin)]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      // An Instagram chat needs no open window for it, a single message still does.
      const ig = await chat('instagram', '10 days');
      expect(await post(ig)).toMatchObject({ status: 409, body: { code: 'windowClosed' } });
      expect(await post(ig, daily())).toMatchObject({ status: 201 });
    });

    it('refuse what cannot be a repeat, and store nothing', async () => {
      const c = await chat();
      const saturday = new Date(Date.now() + (((6 - new Date().getUTCDay() + 7) % 7) || 7) * DAY).toISOString();
      for (const [body, status, code] of [
        [{ repeat: { rule: 'monthly', until: day(5) } }, 400, 'invalid_request'], [{ repeat: { rule: 'daily' } }, 400, 'invalid_request'], [{ repeat: { rule: 'daily', until: '2027-02-30' } }, 400, 'invalid_request'],
        [{ repeat: 'daily' }, 400, 'invalid_request'], [daily({ until: day(-1) }), 400, 'repeatEndTooEarly'], [daily({ until: day(91) }), 400, 'repeatTooLong'],
        [{ send_at: saturday, repeat: { rule: 'weekdays', until: day(30) } }, 400, 'repeatWeekday'],
      ] as const) expect(await post(c, body), JSON.stringify(body)).toMatchObject({ status, body: { code } });
      expect((await post(c, daily(), viewer)).status).toBe(403);
      expect(await post(c, daily(), pair.b.users.owner)).toMatchObject({ status: 404, body: { code: 'notFound' } });
      expect(await rows(c)).toEqual([]);
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [c.contact]);
      expect(await post(c, daily())).toMatchObject({ status: 409, body: { code: 'repeatNotPossible', reason: 'opted_out' } });
      const closed = await chat();
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [closed.id]);
      expect(await post(closed, daily())).toMatchObject({ status: 409, body: { code: 'repeatNotPossible', reason: 'conversation_closed' } });
    });

    it('a member who may not see the chat finds neither it nor its repeat', async () => {
      const c = await chat(), id = await repeat(c, { created_by_user_id: admin.userId }, '-3 hours');
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
      try {
        expect(await post(c, daily())).toMatchObject({ status: 404 });
        expect(await patch(id, { status: 'paused' })).toMatchObject({ status: 404 });
        expect(await list(c, agent)).toEqual([]);
      } finally { await restore(); }
      // Seen, but somebody else's.
      expect(await patch(id, { status: 'paused' })).toMatchObject({ status: 409, body: { code: 'notPending' } });
      expect(await patch(id, { status: 'paused' }, pair.b.users.owner)).toMatchObject({ status: 404 });
      expect(await patch(id, { status: 'paused' }, admin)).toMatchObject({ status: 200, body: { scheduled_reply: { status: 'paused' } } });
    });
  });

  describe('pausing', () => {
    it('a paused message never goes out; it goes on at its own time, or at a new one when that is over', async () => {
      const c = await chat();
      const { id } = (await post(c)).body.scheduled_reply;
      expect(await patch(id, { status: 'pending' })).toMatchObject({ status: 409, body: { code: 'notPaused' } });
      expect(await patch(id, { status: 'paused' })).toMatchObject({ status: 200, body: { scheduled_reply: { status: 'paused' } } });
      expect(await patch(id, { status: 'paused' })).toMatchObject({ status: 409, body: { code: 'notPending' } });
      expect(await patch(id, { status: 'pending' })).toMatchObject({ status: 200, body: { scheduled_reply: { status: 'pending' } } });
      await patch(id, { status: 'paused' }, admin);
      expect(await patch(id, { content: 'secret-words: other' })).toMatchObject({ status: 200, body: { scheduled_reply: { status: 'paused', content: 'secret-words: other' } } });
      await q("UPDATE scheduled_replies SET send_at=now()-interval '1 minute' WHERE id=$1", [id]);
      await job();
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['paused']]);
      expect(await patch(id, { status: 'pending' })).toMatchObject({ status: 409, body: { code: 'newTimeNeeded' } });
      const at = later(3);
      expect(await patch(id, { status: 'pending', send_at: at })).toMatchObject({ status: 200, body: { scheduled_reply: { status: 'pending', send_at: at } } });
      await patch(id, { status: 'paused' });
      expect(await patch(id, { status: 'cancelled' })).toMatchObject({ status: 200, body: { scheduled_reply: { status: 'cancelled' } } });
      expect(await patch(id, { status: 'pending' })).toMatchObject({ status: 409 });
    });

    it('a paused repeat waits, leaves out what passed and goes on with its next time', async () => {
      const c = await chat(), id = await repeat(c, {}, '3 days');
      await q("UPDATE scheduled_replies SET status='paused' WHERE id=$1", [id]);
      await run();
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['paused']]);
      const on = await patch(id, { status: 'pending' });
      expect(on).toMatchObject({ status: 200, body: { scheduled_reply: { id, status: 'pending', repeat: { rule: 'daily' } } } });
      const next = Date.parse(on.body.scheduled_reply.send_at) - Date.now();
      expect(next).toBeGreaterThan(0);
      expect(next).toBeLessThanOrEqual(DAY);
      // After the last day there is nothing to go on with; a closed chat ends it first.
      const over = await chat(), ended = await repeat(over, { status: 'paused', repeat_until: day(-2) }, '3 days');
      expect(await patch(ended, { status: 'pending' })).toMatchObject({ status: 409, body: { code: 'repeatEnded' } });
    });

    it('a chat with a paused message is not closed by itself, and closing it by hand ends a paused repeat', async () => {
      vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', 'true');
      await settings({ auto_resolve_after_hours: 1 });
      const c = await chat();
      await repeat(c, { status: 'paused' });
      await says(c.id, 'agent', '3 hours');
      await q("UPDATE messages SET created_at=now()-interval '4 hours' WHERE conversation_id=$1 AND sender_type='customer'", [c.id]);
      await q("UPDATE conversations SET last_message_at=now()-interval '3 hours' WHERE id=$1", [c.id]);
      const close = () => withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => autoResolveIdle(tx, a.accountId), getWorkerPrisma());
      await close();
      expect((await q('SELECT status FROM conversations WHERE id=$1', [c.id]))[0].status).toBe('open');
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [c.id]);
      await run();
      expect(await states(c)).toEqual(['skipped:conversation_closed']);
      expect(await alerts(c)).toHaveLength(1);
    });

    it('without the close tools what this switch made keeps the chat open, a single waiting message does not; with both off nothing does', async () => {
      vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', '');
      await settings({ auto_resolve_after_hours: 1 });
      const single = { repeat_rule: null, repeat_until: null, repeat_local_at: null, series_id: null };
      const quiet = async (over: Record<string, unknown>) => {
        const c = await chat('whatsapp', '4 hours');
        await repeat(c, over, '-3 hours');
        await says(c.id, 'agent', '3 hours');
        await q("UPDATE conversations SET last_message_at=now()-interval '3 hours' WHERE id=$1", [c.id]);
        return c;
      };
      const chats = [await quiet({ status: 'paused' }), await quiet({}), await quiet({ status: 'sending', claimed_at: new Date(), attempts: 1 }), await quiet({ ...single, status: 'paused' }), await quiet(single)];
      const close = async () => {
        await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => autoResolveIdle(tx, a.accountId), getWorkerPrisma());
        return Promise.all(chats.map(async (c) => (await q('SELECT status FROM conversations WHERE id=$1', [c.id]))[0].status));
      };
      expect(await close()).toEqual(['open', 'open', 'open', 'open', 'closed']);
      vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', '');
      expect(await close()).toEqual(Array(5).fill('closed'));
    });
  });

  describe('sending', () => {
    it.each(['whatsapp', 'instagram'])('goes out once on %s as a bot message, and the next one waits for its day', async (channel) => {
      const c = await chat(channel);
      const flow = (await q("INSERT INTO flows(account_id,user_id,name,status,trigger_type) VALUES($1,$2,'Repeat','active','manual') RETURNING id", [a.accountId, owner.userId]))[0].id;
      await q("INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status) VALUES($1,$2,$3,$4,$5,'active')", [a.accountId, flow, owner.userId, c.contact, c.id]);
      const id = await repeat(c);
      const before = (await q('SELECT bot_paused,first_responded_at,lifecycle_state FROM conversations WHERE id=$1', [c.id]))[0];
      await job();
      expect(provider).toHaveBeenCalledTimes(1);
      const body = String(provider.mock.calls[0][1]?.body);
      expect(body).toContain(TEXT);
      expect(body).not.toMatch(/HUMAN_AGENT/);
      const [sent, next, ...more] = await rows(c);
      expect(more).toEqual([]);
      const [message, ...others] = await bots(c);
      expect(others).toEqual([]);
      expect(message).toMatchObject({ content_text: TEXT, interactive_payload: { holding: true }, status: 'sent', sender_id: null });
      expect(sent).toMatchObject({ id, status: 'sent', message_id: message.id });
      expect(next).toMatchObject({ status: 'pending', series_id: sent.series_id, content: TEXT, message_id: null });
      expect(next.send_at.getTime() - sent.send_at.getTime()).toBe(DAY);
      // The bot is not paused, the flow goes on, and no person answered.
      expect((await q('SELECT bot_paused,first_responded_at,lifecycle_state FROM conversations WHERE id=$1', [c.id]))[0]).toEqual(before);
      expect((await q('SELECT status FROM flow_runs WHERE conversation_id=$1', [c.id]))).toEqual([{ status: 'active' }]);
      expect((await q('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:scheduled-reply:${id}`]))).toEqual([{ status: 'accepted' }]);
      // Again, and by the runner of the single ones: nothing more.
      expect(await run()).toBe(0);
      await runScheduledReplies(a.accountId);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await alerts(c)).toEqual([]);
    });

    it('two workers at once send one and make one next', async () => {
      for (let i = 0; i < 4; i += 1) {
        const c = await chat();
        await repeat(c);
        provider.mockClear();
        await Promise.all([run(), run(), run()]);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(await states(c)).toEqual(['sent', 'pending']);
      }
    });

    it('the database itself refuses a second message for the same time, and a second live repeat', async () => {
      const c = await chat(), id = await repeat(c, { status: 'cancelled' });
      const [{ series_id, send_at }] = await rows(c);
      await expect(repeat(c, { series_id, send_at, status: 'cancelled' })).rejects.toThrow('scheduled_replies_series_time');
      await repeat(c, { status: 'paused' });
      await expect(repeat(c)).rejects.toThrow('scheduled_replies_one_repeat');
      await expect(q("UPDATE scheduled_replies SET status='pending' WHERE id=$1", [id])).rejects.toThrow('scheduled_reply_status_transition');
    });

    it('keeps its local time over a clock change', async () => {
      await settings({ timezone: 'America/New_York' });
      const c = await chat();
      // New York goes forward on 14 March 2027: 09:00 is 14:00 UTC the day before and 13:00 after.
      const at = new Date('2027-03-13T14:00:00Z');
      await repeat(c, { send_at: at, repeat_local_at: '2027-03-13 09:00', repeat_until: '2027-03-20', created_at: new Date('2027-03-12T14:00:00Z') });
      await q("UPDATE messages SET created_at='2027-03-13T10:00:00Z' WHERE conversation_id=$1", [c.id]);
      await run(() => new Date('2027-03-13T14:00:20Z'));
      expect(provider).toHaveBeenCalledTimes(1);
      expect((await rows(c)).map((r) => [r.status, r.send_at.toISOString(), r.wall])).toEqual([
        ['sent', at.toISOString(), '2027-03-13 09:00'], ['pending', '2027-03-14T13:00:00.000Z', '2027-03-14 09:00']]);
    });

    it('ends quietly after its last day', async () => {
      const c = await chat();
      const wall = (await q("SELECT to_char(date_trunc('minute',now())-interval '1 minute','YYYY-MM-DD') AS day"))[0].day;
      await repeat(c, { repeat_until: wall });
      await run();
      expect([await states(c), await alerts(c)]).toEqual([['sent'], []]);
    });

    it('a change counts from the message that waits on; one that is going out cannot be changed', async () => {
      const c = await chat(), { id } = (await post(c, daily())).body.scheduled_reply;
      const at = new Date(Date.now() + 5 * 3_600_000);
      at.setUTCSeconds(0, 0);
      expect(await patch(id, { content: 'secret-words: new', send_at: at.toISOString(), repeat: { until: day(20) } }))
        .toMatchObject({ status: 200, body: { scheduled_reply: { content: 'secret-words: new', repeat: { rule: 'daily', until: day(20) } } } });
      expect(await patch(id, { repeat: { until: day(95) } })).toMatchObject({ status: 400, body: { code: 'repeatTooLong' } });
      const single = (await post(c)).body.scheduled_reply.id;
      expect(await patch(single, { repeat: { until: day(5) } })).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
      await q('DELETE FROM scheduled_replies WHERE id=$1', [single]);
      const clock = () => new Date(at.getTime() + 1000);
      const refused: unknown[] = [];
      h.between = async () => { for (const body of [{ content: 'secret-words: late' }, { status: 'paused' }, { status: 'cancelled' }]) refused.push((await patch(id, body)).body.code); };
      await run(clock);
      expect(refused).toEqual(['notPending', 'notPending', 'notPending']);
      expect(String(provider.mock.calls[0][1]?.body)).toContain('secret-words: new');
      const [sent, next] = await rows(c);
      expect([sent.status, next.status, next.content, next.wall]).toEqual(['sent', 'pending', 'secret-words: new', new Date(at.getTime() + DAY).toISOString().slice(0, 16).replace('T', ' ')]);
    });

    it('two members who change its time and its text at once both keep their change, and its time of day follows', async () => {
      for (let i = 0; i < 5; i += 1) {
        const c = await chat(), { id } = (await post(c, daily())).body.scheduled_reply;
        const at = new Date(Date.now() + 6 * 3_600_000);
        at.setUTCSeconds(0, 0);
        const both = await Promise.all([patch(id, { send_at: at.toISOString() }), patch(id, { content: 'secret-words: both' }, admin)]);
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(await rows(c)).toMatchObject([{ content: 'secret-words: both', send_at: at, wall: at.toISOString().slice(0, 16).replace('T', ' ') }]);
      }
    });

    it('a worker that was down for two days sends no old one, and missed ones are no skips', async () => {
      const c = await chat();
      await repeat(c, { skipped_in_row: 2 }, '2 days');
      await run();
      expect(provider).not.toHaveBeenCalled();
      const [missed, next, ...more] = await rows(c);
      expect(more).toEqual([]);
      expect([missed.status, missed.reason_code, next.status, next.skipped_in_row]).toEqual(['skipped', 'missed', 'pending', 2]);
      expect(next.send_at.getTime()).toBeGreaterThan(Date.now());
      expect(await alerts(c)).toEqual([]);
      // On the edge: 14 minutes late still goes, 16 does not.
      expect(REPEAT_LATE_MS).toBe(15 * 60_000);
      for (const [age, calls] of [['14 minutes', 1], ['16 minutes', 0]] as const) {
        provider.mockClear();
        await repeat(await chat(), {}, age);
        await run();
        expect(provider, age).toHaveBeenCalledTimes(calls);
      }
    });

    it('waits while the switch is off, and what passed meanwhile is not sent later', async () => {
      const c = await chat();
      await repeat(c, {}, '20 minutes');
      vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', '');
      const jobs = () => q("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type='inbox.scheduled_replies_due' AND status='pending'", [a.accountId]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      await scheduleFollowUpSweeps();
      expect(await jobs()).toEqual([]);
      await job();
      expect([await run(), provider.mock.calls.length, await states(c)]).toEqual([0, 0, ['pending']]);
      vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', 'true');
      await scheduleFollowUpSweeps();
      expect(await jobs()).toHaveLength(1);
      await run();
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['skipped:missed', 'pending']]);
    });

    it('another workspace’s run touches nothing here', async () => {
      const c = await chat();
      await repeat(c);
      await withJobScope({ accountId: pair.b.accountId, role: 'owner' }, () => runScheduledRepeats(pair.b.accountId));
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['pending']]);
    });
  });

  describe('a worker that vanished after the claim', () => {
    const left = async (minutes: number, intent?: string) => {
      const c = await chat();
      const id = await repeat(c, { status: 'sending', claimed_at: new Date(Date.now() - minutes * 60_000), attempts: 1 }, `${minutes} minutes`);
      if (intent) await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,$3,$4)", [a.accountId, `${a.accountId}:scheduled-reply:${id}`, intent, intent === 'accepted' ? { whatsapp_message_id: 'wamid.earlier' } : null]);
      await run();
      expect(provider).not.toHaveBeenCalled();
      return c;
    };
    it('is given ten minutes, then its intent decides and nothing is sent again', async () => {
      expect(await states(await left(9))).toEqual(['sending']);
      expect(await states(await left(11))).toEqual(['skipped:missed', 'pending']);
      expect(await states(await left(11, 'accepted'))).toEqual(['sent', 'pending']);
      const unclear = await left(11, 'dispatching');
      expect(await states(unclear)).toEqual(['unknown']);
      expect(await alerts(unclear)).toHaveLength(1);
      expect(await states(await left(11, 'failed'))).toEqual(['failed:send_failed']);
    });
    it('and one that comes back late does not send what was given up', async () => {
      const c = await chat(), id = await repeat(c);
      h.between = async () => {
        h.between = null;
        await q("UPDATE scheduled_replies SET claimed_at=now()-interval '11 minutes' WHERE id=$1", [id]);
        // The intent of the slow one is there already: what became of it is unclear to the other worker.
        await run();
      };
      await run();
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['unknown']]);
    });
  });

  describe('what ends it', () => {
    const contact = (sql: string) => (c: Chat) => q(`UPDATE contacts SET ${sql} WHERE id=$1`, [c.contact]);
    const conversation = (sql: string) => (c: Chat) => q(`UPDATE conversations SET ${sql} WHERE id=$1`, [c.id]);
    const STOPS: [string, (c: Chat) => unknown, string][] = [
      ['the chat is closed', conversation("status='closed'"), 'conversation_closed'],
      ['the chat was closed and opened again', async (c) => { await conversation("status='closed'")(c); await conversation("status='open'")(c); }, 'conversation_closed'],
      ['the contact is blocked', contact('blocked_at=now()'), 'contact_blocked'],
      ['the contact opted out', contact('opted_out_at=now()'), 'opted_out'],
      ['the chat is in Spam', conversation('spam_at=now()'), 'spam'],
      ['its maker left', () => q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]), 'creator_left'],
      ['its maker may only read now', () => q("UPDATE account_memberships SET role='viewer' WHERE account_id=$1 AND user_id=$2", [a.accountId, agent.userId]), 'creator_left'],
      ['its maker lost the channel', () => q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]), 'creator_left'],
      ['its maker sees only own chats and it is somebody else’s', async (c) => { await settings({ agent_visibility: 'assigned' }); await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.id, admin.userId]); }, 'creator_left'],
    ];
    const told = async (c: Chat, reason: string, gone: boolean) => {
      const told = await alerts(c);
      if (gone) return expect(told).toEqual([]);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ user_id: agent.userId, title: 'Repeated message stopped', ...(reason === 'creator_left' ? { link: null, conversation_id: null } : { link: `/inbox?c=${c.id}`, conversation_id: c.id }) });
      expect(JSON.stringify(told)).not.toContain('secret-words');
    };
    it.each(STOPS)('%s: at once, also while it waits or is paused, and its maker is told', async (_name, change, reason) => {
      for (const over of [{}, { status: 'paused' }]) {
        // Two days ahead: the reason does not wait for the next message.
        const c = await chat();
        await repeat(c, over, '-2 days');
        await new Promise((resolve) => setTimeout(resolve, 5));
        await change(c);
        try {
          await run();
          expect([provider.mock.calls.length, await states(c)]).toEqual([0, [`skipped:${reason}`]]);
          await told(c, reason, _name === 'its maker left');
          await run();
          expect((await rows(c))).toHaveLength(1);
        } finally { await restore(); await settings(); }
      }
    });
    it('the sweep finds a workspace whose repeat must end before it is due', async () => {
      const due = async () => (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM crm_due_scheduled_repeat_accounts()`).some((r) => r.account_id === a.accountId);
      const c = await chat();
      await repeat(c, {}, '-2 days');
      expect(await due()).toBe(false);
      for (const [change, back] of [["status='closed'", "status='open',reopened_at=NULL"], ['spam_at=now()', 'spam_at=NULL']]) {
        await conversation(change)(c);
        expect(await due(), change).toBe(true);
        await conversation(back)(c);
      }
      await contact('opted_out_at=now()')(c);
      expect(await due()).toBe(true);
    });
    it.each(STOPS)('%s between the claim and the send: nothing goes out', async (_name, change, reason) => {
      const c = await chat();
      await repeat(c);
      h.between = async () => { expect(await states(c)).toEqual(['sending']); await change(c); };
      try {
        await run();
        expect([provider.mock.calls.length, await states(c)]).toEqual([0, [`skipped:${reason}`]]);
        expect(await bots(c)).toEqual([]);
        await told(c, reason, _name === 'its maker left');
      } finally { await restore(); await settings(); }
    });

    const SKIPS: [string, (c: Chat) => unknown, string][] = [
      ['the 24 hours are over', (c) => q("UPDATE messages SET created_at=now()-interval '25 hours' WHERE conversation_id=$1 AND sender_type='customer'", [c.id]), 'window_closed'],
      ['the number is disconnected', () => q("UPDATE whatsapp_config SET status='disconnected',access_token='' WHERE id=$1", [a.whatsappConfigId]), 'channel_off'],
      ['the workspace is suspended', () => q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason) VALUES($1,'admin_suspended',now(),'test')", [a.accountId]), 'channel_off'],
    ];
    it.each(SKIPS)('%s: skips one, and the third in a row ends it', async (_name, change, reason) => {
      const c = await chat();
      await repeat(c);
      try {
        await change(c);
        for (let i = 1; i <= 3; i += 1) {
          await run();
          const all = await rows(c);
          expect(all.map((r) => r.status)).toEqual(i < 3 ? [...Array(i).fill('skipped'), 'pending'] : Array(3).fill('skipped'));
          expect(all[i - 1].reason_code).toBe(reason);
          expect(await alerts(c)).toHaveLength(i < 3 ? 0 : 1);
          if (i < 3) {
            expect(all[i].skipped_in_row).toBe(i);
            await q("UPDATE scheduled_replies SET send_at=now()-interval '1 second'*$2 WHERE id=$1", [all[i].id, 30 - i]);
          }
        }
        expect(provider).not.toHaveBeenCalled();
      } finally { await restore(); }
    });
    it.each(SKIPS)('%s between the claim and the send: a skip, not a failed send', async (_name, change, reason) => {
      const c = await chat();
      await repeat(c);
      h.between = () => change(c) as Promise<unknown>;
      try {
        await run();
        expect([provider.mock.calls.length, await states(c)]).toEqual([0, [`skipped:${reason}`, 'pending']]);
      } finally { await restore(); }
    });
    it('one that goes out starts the count again', async () => {
      const c = await chat();
      await repeat(c, { skipped_in_row: 2 });
      await run();
      expect((await rows(c)).map((r) => [r.status, r.skipped_in_row])).toEqual([['sent', 2], ['pending', 0]]);
    });
    it('Instagram: after 24 hours nothing goes out, also where staff may still answer with the tag', async () => {
      const c = await chat('instagram', '30 hours');
      await repeat(c);
      await run();
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['skipped:window_closed', 'pending']]);
    });
    it('the switch turned off between the claim and the send', async () => {
      const c = await chat();
      await repeat(c);
      h.between = async () => { vi.stubEnv('INBOX_SCHEDULE_TOOLS_ENABLED', ''); };
      await run();
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['skipped:missed', 'pending']]);
    });

    it('a refused send ends it', async () => {
      const c = await chat();
      await repeat(c);
      provider.mockImplementation(async () => json(400, { error: { code: 100, message: 'Bad' } }));
      await run();
      expect([provider.mock.calls.length, await states(c), await bots(c)]).toEqual([1, ['failed:send_failed'], []]);
      expect((await alerts(c))[0].body).toContain('could not be sent');
    });
    it('a send refused for the rate goes out once a moment later', async () => {
      const c = await chat();
      await repeat(c);
      provider.mockImplementationOnce(async () => json(400, { error: { code: 130429, message: 'Rate' } }));
      await run();
      expect([provider.mock.calls.length, await states(c)]).toEqual([2, ['sent', 'pending']]);
    });
    it.each([
      ['fails before the last check', async () => { throw new Error('database gone'); }, ['failed:send_failed']],
      ['finds the number disconnected', () => q("UPDATE whatsapp_config SET status='disconnected',access_token='' WHERE id=$1", [a.whatsappConfigId]), ['skipped:channel_off', 'pending']],
    ] as [string, () => Promise<unknown>, string[]][])('a second try after the rate that %s: nothing left, so it is not unclear', async (_name, second, ends) => {
      const c = await chat();
      await repeat(c);
      provider.mockImplementationOnce(async () => json(400, { error: { code: 130429, message: 'Rate' } }));
      let tries = 0;
      h.between = async () => { if (++tries === 2) await second(); };
      try {
        await run();
        expect([tries, provider.mock.calls.length, await states(c), await bots(c)]).toEqual([2, 1, ends, []]);
      } finally { await restore(); }
    });
    it.each(['whatsapp', 'instagram'])('an unclear send on %s ends it, waits for a person and is never sent again', async (channel) => {
      const c = await chat(channel), id = await repeat(c);
      provider.mockImplementation(async () => { throw new Error('socket hang up'); });
      await run();
      expect([provider.mock.calls.length, await states(c)]).toEqual([1, ['unknown']]);
      const [message] = await bots(c);
      expect(message).toMatchObject({ status: 'unknown', content_text: TEXT });
      expect((await alerts(c))[0].body).toContain('could not confirm');
      expect((await listNeedsReview(owner.context as never, {} as never)).items.some((item) => item.kind === 'scheduled_reply' && item.conversation_id === c.id)).toBe(true);
      await run();
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await patch(id, { reconcile: 'sent' })).toMatchObject({ status: 200, body: { scheduled_reply: { status: 'sent' } } });
      expect((await bots(c))[0].status).toBe('sent');
      await run();
      expect(await states(c)).toEqual(['sent']);
    });
    it('cancelling the message that waits', async () => {
      const c = await chat(), { id } = (await post(c, daily())).body.scheduled_reply;
      expect(await patch(id, { status: 'cancelled' }, admin)).toMatchObject({ status: 200 });
      await run(() => new Date(Date.now() + 2 * 3_600_000 + 1000));
      expect([provider.mock.calls.length, await states(c)]).toEqual([0, ['cancelled']]);
      expect(await post(c, daily())).toMatchObject({ status: 201 });
    });
  });

  describe('chats and contacts that go', () => {
    it('Delete chat ends a repeat at once, also one that is going out; Clear keeps what waits', async () => {
      const gone = await chat();
      await repeat(gone);
      h.between = () => requestChatDelete(admin.context as never, gone.id, 'delete');
      await run();
      // It had not left yet when the chat went; whatever became of it, no next one waits.
      expect((await states(gone)).filter((s) => s === 'pending' || s === 'paused')).toEqual([]);
      h.between = null;
      const c = await chat();
      await repeat(c, {}, '-3 hours');
      await post(c);
      const single = (await rows(c)).find((r) => !r.series_id).id;
      await patch(single, { status: 'paused' });
      await requestChatDelete(admin.context as never, c.id, 'clear');
      const deletion = async (id: string) => (await q("SELECT id::text,payload FROM jobs WHERE type='inbox.chat_delete' AND payload->>'conversationId'=$1 ORDER BY created_at DESC LIMIT 1", [id]))[0];
      const clear = await deletion(c.id);
      await runChatDelete(a.accountId, clear.payload, clear.id);
      expect((await states(c)).sort()).toEqual(['paused', 'pending']);
      await q("DELETE FROM jobs WHERE type='inbox.chat_delete'");
      await requestChatDelete(admin.context as never, c.id, 'delete');
      expect((await states(c)).sort()).toEqual(['cancelled', 'paused']);
      const erase = await deletion(c.id);
      expect(await runChatDelete(a.accountId, erase.payload, erase.id)).toBe('deleted');
      expect(await rows(c)).toEqual([]);
    });

    it('merging contacts moves paused messages; of two repeats the kept chat’s goes on and the other maker is told', async () => {
      const keep = await chat(), other = await chat();
      const kept = await repeat(keep, { created_by_user_id: admin.userId }, '-3 hours'), ended = await repeat(other, { status: 'paused' }, '-3 hours');
      const { id: single } = (await post(other)).body.scheduled_reply;
      await patch(single, { status: 'paused' });
      await q("UPDATE contacts SET phone='' WHERE id=$1", [other.contact]);
      await mergeContacts(admin.context as never, keep.contact, other.contact);
      expect((await rows(keep)).map((r) => [r.id, r.status]).sort()).toEqual([[kept, 'pending'], [single, 'paused']].sort());
      expect(await q("SELECT user_id::text,body,link FROM notifications WHERE dedupe_key=$1", [`repeat-stopped:${ended}`]))
        .toEqual([{ user_id: agent.userId, link: `/inbox?c=${keep.id}`, body: expect.stringContaining('merged') }]);
      // Only the merged one has a repeat: it moves.
      const keep2 = await chat(), other2 = await chat(), moves = await repeat(other2, {}, '-3 hours');
      await q("UPDATE contacts SET phone='' WHERE id=$1", [other2.contact]);
      await mergeContacts(admin.context as never, keep2.contact, other2.contact);
      expect((await rows(keep2)).map((r) => r.id)).toEqual([moves]);
    });

    it('erasing the contact takes everything with it', async () => {
      const c = await chat();
      await repeat(c);
      await runContactErasure(a.accountId, { contactId: c.contact, requestedBy: admin.userId });
      expect(await rows(c)).toEqual([]);
      await run();
      expect(provider).not.toHaveBeenCalled();
    });
  });
});
