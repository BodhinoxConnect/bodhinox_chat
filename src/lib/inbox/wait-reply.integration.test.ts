// A04 (237) on a real PostgreSQL: the holding reply. The settings route (sessions, CSRF, RLS), the job, the claim and the intent are
// real, and so are both senders; only the provider's answer is a fake. Every rule alone stops the message, it leaves at most once
// whatever happens in between, and the customer still counts as waiting afterwards.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ between: null as null | (() => Promise<unknown>), last: null as null | (() => Promise<unknown>) }));
// For a WhatsApp chat: `between` runs after the claim, `last` once the sender has the chat and its number, directly before our last check.
vi.mock('@/lib/automations/meta-send', async (original) => {
  const real = await original<typeof import('@/lib/automations/meta-send')>();
  return { ...real, engineSendText: async (input: Parameters<typeof real.engineSendText>[0]) => {
    await h.between?.();
    return real.engineSendText({ ...input, beforeSend: async () => { await h.last?.(); await input.beforeSend?.(); } });
  } };
});
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: async () => ({ consumed: false }), startFlowById: async () => {} }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: async () => false, runAutomationsForTrigger: async () => {} }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: async () => {}, recordUnreadableInbound: async () => {} }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));

import { GET as getSettings, PUT as putSettings } from '@/app/api/inbox/settings/route';
import { attentionCounts } from '@/lib/analytics/insights';
import { loadDashboardOperations } from '@/lib/dashboard/operations';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requestChatDelete } from '@/lib/inbox/chat-delete-job';
import { listInboxConversations } from '@/lib/inbox/conversation-list';
import { parseListQuery } from '@/lib/inbox/inbox-filters';
import { handleInboxJob } from '@/lib/inbox/jobs';
import { autoResolveIdle } from '@/lib/inbox/lifecycle';
import { notifySlaBreaches } from '@/lib/inbox/sla';
import { runWaitReply } from '@/lib/inbox/wait-reply';
import { queueWaitReply } from '@/lib/inbox/wait-reply-queue';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const databases = fixtureDatabaseUrls();
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
const TEXT = 'secret-words: we will be with you soon';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const CLOSED_NOW = { sun: [{ start: '03:00', end: '03:01' }] };

describe.skipIf(!databases)('[TEN-01][DUR-01] the holding reply (A04 237)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let instagram = '', n = 0;
  const logs: unknown[] = [];
  /** What the provider answers; every call is counted. */
  const provider = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const accepted = async (url: string) => (url.includes('instagram') ? json(200, { recipient_id: '1', message_id: `mid.${randomUUID()}` }) : json(200, { messages: [{ id: `wamid.${randomUUID()}` }] }));

  type Chat = { id: string; contact: string; message: string };
  const says = async (chat: string, sender: string, age: string, over: Record<string, unknown> = {}) => {
    const row = { account_id: a.accountId, conversation_id: chat, sender_type: sender, content_type: 'text', content_text: 'secret-words', status: sender === 'customer' ? 'delivered' : 'sent', message_id: `x.${randomUUID()}`, ...over };
    const keys = Object.keys(row);
    return (await q(`INSERT INTO messages(${keys.join(',')},created_at) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')},now()-$${keys.length + 1}::interval) RETURNING id::text`, [...Object.values(row), age]))[0].id as string;
  };
  /** A chat with the team whose customer wrote `age` ago. */
  async function waiting(options: { channel?: string; age?: string; message?: Record<string, unknown> } = {}): Promise<Chat> {
    const { channel = 'whatsapp', age = '30 minutes' } = options, ig = channel === 'instagram';
    const contact = (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text',
      [a.accountId, owner.userId, ig ? '' : `9195${String(Date.now()).slice(-5)}${100 + ++n}`, 'Wait test']))[0].id;
    if (ig) await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)",
      [a.accountId, contact, instagram, `7${String(Date.now()).slice(-8)}${100 + ++n}`]);
    const id = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,status,created_at)
      VALUES($1,$2,$3,$4,$5,$6,'open',now()-interval '3 days') RETURNING id::text`, [a.accountId, owner.userId, contact, channel, ig ? null : a.whatsappConfigId, ig ? instagram : null]))[0].id;
    const message = await says(id, 'customer', age, options.message);
    await q("UPDATE conversations SET lifecycle_state='requesting',status='open',last_message_at=now()-$2::interval WHERE id=$1", [id, age]);
    return { id, contact, message };
  }
  /** As the worker runs it: in the workspace's job scope. */
  const run = (c: Chat, message = c.message) => withJobScope({ accountId: a.accountId, role: 'owner' }, () => runWaitReply(a.accountId, { conversationId: c.id, messageId: message }));
  const claims = async (c: Chat) => (await q('SELECT window_key FROM away_message_sends WHERE conversation_id=$1', [c.id])).map((r) => r.window_key);
  const intent = async (c: Chat) => (await q('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:wait-reply:${c.message}`]))[0]?.status;
  const jobs = async (message: string) => q(`SELECT dedupe_key,payload,round(extract(epoch FROM run_at-(SELECT created_at FROM messages WHERE id=$1::uuid))/60)::int AS after FROM jobs
    WHERE type='inbox.wait_reply' AND payload->>'messageId'=$1::text ORDER BY created_at,dedupe_key`, [message]);
  const bots = async (c: Chat) => q("SELECT content_text,interactive_payload,status FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [c.id]);
  const configure = (values: Record<string, unknown> = {}) => {
    const row = { wait_reply_whatsapp_enabled: true, wait_reply_instagram_enabled: true, wait_reply_text: TEXT, wait_reply_minutes: 10, wait_reply_sooner_when_offline: false,
      wait_reply_later_in_chat: false, working_hours: '{}', timezone: 'UTC', auto_resolve_after_hours: null, sla_first_response_minutes: null, ...values };
    const keys = Object.keys(row);
    return q(`INSERT INTO workspace_inbox_settings(account_id,${keys.join(',')}) VALUES($1,${keys.map((_, i) => `$${i + 2}`).join(',')})
      ON CONFLICT(account_id) DO UPDATE SET ${keys.map((k) => `${k}=EXCLUDED.${k}`).join(',')}`, [a.accountId, ...Object.values(row)]);
  };
  const online = (user: FixtureUser) => q("INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',now())", [a.accountId, user.userId]);
  const save = async (patch: Record<string, unknown>, user = owner) =>
    answer(await callRoute(putSettings, await signedRequest(user, 'PUT', '/api/inbox/settings', { timezone: 'UTC', working_hours: {}, ...patch })));
  const settings = async (user = viewer) => (await answer(await callRoute(getSettings, await signedRequest(user, 'GET', '/api/inbox/settings')))).body;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'wait' });
    a = pair.a;
    ({ owner, admin, agent, viewer } = a.users);
    await q('UPDATE whatsapp_config SET access_token=$2 WHERE id=$1', [a.whatsappConfigId, encrypt('test-only-token')]);
    instagram = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text`, [a.accountId, `86${String(Date.now()).slice(-9)}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], owner.userId]))[0].id;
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
    for (const [k, v] of Object.entries({ INBOX_WAIT_REPLY_ENABLED: 'true', INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
      INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(k, v);
    h.between = h.last = null;
    provider.mockReset().mockImplementation(accepted);
    vi.stubGlobal('fetch', provider);
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
    await q('DELETE FROM member_presence WHERE account_id=$1', [a.accountId]);
    await configure();
  });
  afterEach(() => {
    expect(JSON.stringify(logs)).not.toContain('secret-words');
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('settings', () => {
    it('are absent and ignored while the switch is off, and what is stored stays', async () => {
      vi.stubEnv('INBOX_WAIT_REPLY_ENABLED', '');
      expect(await save({ wait_reply_text: 'other', wait_reply_minutes: 3 })).toMatchObject({ status: 200 });
      const body = await settings();
      expect(Object.keys(body).concat(Object.keys(body.settings)).filter((key) => key.startsWith('wait_reply'))).toEqual([]);
      vi.stubEnv('INBOX_WAIT_REPLY_ENABLED', 'true');
      expect(await settings()).toMatchObject({ wait_reply_available: true, wait_reply_suggestion: 'Thank you for your message. Our team will reply as soon as possible.',
        settings: { wait_reply_text: TEXT, wait_reply_minutes: 10, wait_reply_whatsapp_enabled: true } });
    });
    it('only admins change them, one key at a time, and another card of the page changes none', async () => {
      expect((await save({ wait_reply_minutes: 20 }, agent)).status).toBe(403);
      expect(await save({ wait_reply_minutes: 20, wait_reply_later_in_chat: true }, admin)).toMatchObject({ status: 200, body: { settings: { wait_reply_minutes: 20, wait_reply_later_in_chat: true, wait_reply_text: TEXT } } });
      expect((await save({})).body.settings).toMatchObject({ wait_reply_minutes: 20, wait_reply_whatsapp_enabled: true });
      expect(await q('SELECT 1 FROM workspace_inbox_settings WHERE account_id=$1 AND wait_reply_minutes IS NOT NULL', [pair.b.accountId])).toEqual([]);
    });
    it.each<[Record<string, unknown>, string]>([
      [{ wait_reply_minutes: 4 }, 'invalid_wait_reply_minutes'], [{ wait_reply_minutes: 721 }, 'invalid_wait_reply_minutes'], [{ wait_reply_minutes: '10' }, 'invalid_wait_reply_minutes'],
      [{ wait_reply_text: 'x'.repeat(301) }, 'invalid_wait_reply_text'], [{ wait_reply_text: 'Hi {{name}}' }, 'invalid_wait_reply_text'], [{ wait_reply_text: 5 }, 'invalid_wait_reply_text'],
      [{ wait_reply_instagram_enabled: 'yes' }, 'invalid_wait_reply'], [{ wait_reply_later_in_chat: null }, 'invalid_wait_reply'],
      [{ wait_reply_text: ' ' }, 'wait_reply_incomplete'], [{ wait_reply_minutes: null }, 'wait_reply_incomplete'],
    ])('%o is refused with %s and changes nothing', async (patch, code) => {
      expect(await save({ timezone: 'Asia/Kolkata', ...patch })).toMatchObject({ status: 400, body: { code } });
      expect((await settings()).settings).toMatchObject({ timezone: 'UTC', wait_reply_text: TEXT, wait_reply_minutes: 10 });
    });
    it('a text and minutes can go once both channels are off', async () => {
      expect((await save({ wait_reply_whatsapp_enabled: false, wait_reply_instagram_enabled: false, wait_reply_text: '', wait_reply_minutes: null })).body.settings)
        .toMatchObject({ wait_reply_text: null, wait_reply_minutes: null });
    });
  });

  describe('the text', () => {
    it.each(['whatsapp', 'instagram'])('goes once on %s, marked, and the customer still waits', async (channel) => {
      await configure({ auto_resolve_after_hours: 1, sla_first_response_minutes: 5, wait_reply_minutes: 90 });
      const c = await waiting({ channel, age: '2 hours' });
      await q("UPDATE conversations SET first_responded_at=NULL,first_response_due_at=now()-interval '1 hour' WHERE id=$1", [c.id]);
      const asWorker = <T>(work: Parameters<typeof withTenant<T>>[1]) => withTenant<T>({ accountId: a.accountId, role: 'owner' }, work, getWorkerPrisma());
      const facts = async () => {
        const list = await listInboxConversations(owner.context as never, { ...parseListQuery(new URLSearchParams()), filter: 'waiting' as never }, { limit: 100 });
        const row = list.conversations.find((x) => x.id === c.id);
        return { listed: !!row, reply: (row as { last_reply_at?: unknown } | undefined)?.last_reply_at ?? null,
          dashboard: (await loadDashboardOperations(owner.context as never)).attention.waiting,
          insights: await asWorker((tx) => attentionCounts(tx, a.accountId, 'UTC')) };
      };
      const before = await facts();
      expect(before.listed).toBe(true);
      expect(await run(c)).toBe('sent');
      expect(provider).toHaveBeenCalledTimes(1);
      expect(String(provider.mock.calls[0][1]?.body)).toContain(TEXT);
      expect(await bots(c)).toEqual([{ content_text: TEXT, interactive_payload: { holding: true }, status: 'sent' }]);
      expect([await intent(c), await claims(c)]).toEqual(['accepted', [`wait:${c.message}`]]);
      expect(await facts()).toEqual(before);
      // Not closed as answered; the overdue alert still comes.
      await q("UPDATE messages SET created_at=now()-interval '90 minutes' WHERE conversation_id=$1 AND sender_type='bot'", [c.id]);
      await q("UPDATE conversations SET last_message_at=now()-interval '90 minutes',updated_at=now()-interval '90 minutes' WHERE id=$1", [c.id]);
      await asWorker((tx) => autoResolveIdle(tx, a.accountId) as never);
      expect(await q('SELECT status,first_responded_at FROM conversations WHERE id=$1', [c.id])).toEqual([{ status: 'open', first_responded_at: null }]);
      expect(await asWorker((tx) => notifySlaBreaches(tx, a.accountId) as never)).toBeGreaterThan(0);
      // The job again, and the worker's own route to it.
      expect(await run(c)).toBe('handled');
      await handleInboxJob(a.accountId, 'inbox.wait_reply', { conversationId: c.id, messageId: c.message });
      expect(provider).toHaveBeenCalledTimes(1);
    });

    const contact = (sql: string) => (c: Chat) => q(`UPDATE contacts SET ${sql} WHERE id=$1`, [c.contact]);
    const chat = (sql: string) => (c: Chat) => q(`UPDATE conversations SET ${sql} WHERE id=$1`, [c.id]);
    const RULES: [string, (c: Chat) => unknown, string][] = [
      ['the switch is off', () => vi.stubEnv('INBOX_WAIT_REPLY_ENABLED', ''), 'switch_off'],
      ['the channel is off', () => configure({ wait_reply_whatsapp_enabled: false }), 'setting_off'],
      ['the chat is closed', chat("status='closed'"), 'closed'],
      ['the chat is with the bot', chat("lifecycle_state='bot'"), 'with_bot'],
      ['a bot still has its turn', (c) => q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at) VALUES('ai.auto_reply_burst',$1,$2,$3,now()+interval '1 hour')", [a.accountId, JSON.stringify({ conversationId: c.id }), randomUUID()]), 'with_bot'],
      ['the chat is in Spam', chat('spam_at=now()'), 'spam'],
      ['the contact is blocked', contact('blocked_at=now()'), 'contact'],
      ['the contact opted out', contact('opted_out_at=now()'), 'contact'],
      ['the workspace is suspended', () => q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason) VALUES($1,'admin_suspended',now(),'test')", [a.accountId]), 'workspace'],
      ['the number is disconnected', () => q("UPDATE whatsapp_config SET status='disconnected',access_token='' WHERE id=$1", [a.whatsappConfigId]), 'unavailable'],
      ['it is outside working hours', () => configure({ working_hours: JSON.stringify(CLOSED_NOW) }), 'outside_hours'],
      ['a person answered', (c) => says(c.id, 'agent', '1 minute'), 'answered'],
      ['a bot answered', (c) => says(c.id, 'bot', '1 minute'), 'answered'],
      ['a person answered earlier in this round', (c) => says(c.id, 'agent', '2 hours'), 'person_answered'],
      ['the wait was made longer', () => configure({ wait_reply_minutes: 60 }), 'too_early'],
      ['the customer deleted the message', (c) => q('UPDATE messages SET deleted_by_customer_at=now() WHERE id=$1', [c.message]), 'message'],
      ['the 24 hours are over', (c) => q("UPDATE messages SET created_at=now()-interval '25 hours' WHERE id=$1", [c.message]), 'window_closed'],
      ['it is an hour later than the workspace’s minutes', (c) => q("UPDATE messages SET created_at=now()-interval '71 minutes' WHERE id=$1", [c.message]), 'too_late'],
      ['somebody asked to clear the chat', (c) => requestChatDelete(admin.context as never, c.id, 'clear'), 'gone'],
      ['somebody asked to delete the chat', (c) => requestChatDelete(admin.context as never, c.id, 'delete'), 'gone'],
    ];
    const restore = async () => {
      await q('DELETE FROM account_lifecycle WHERE account_id=$1', [a.accountId]);
      await q("UPDATE whatsapp_config SET status='connected',access_token=$2 WHERE id=$1", [a.whatsappConfigId, encrypt('test-only-token')]);
    };
    it.each(RULES)('does not go when %s', async (_name, change, outcome) => {
      const c = await waiting();
      try {
        await change(c);
        expect(await run(c)).toBe(outcome);
        expect([provider.mock.calls.length, await claims(c), await intent(c)]).toEqual([0, [], undefined]);
      } finally { await restore(); }
    });
    it.each(RULES)('is held back at the last moment when %s after the claim', async (_name, change, outcome) => {
      const c = await waiting();
      h.between = async () => { expect(await claims(c)).toEqual([`wait:${c.message}`]); await change(c); };
      try {
        // The sender itself refuses these two before our last check: the job is tried again and ends then.
        if (outcome === 'workspace' || outcome === 'unavailable') await expect(run(c)).rejects.toThrow('could not be prepared');
        else expect(await run(c)).toBe(outcome);
        // Nothing left, and the claim is given back.
        expect([provider.mock.calls.length, await claims(c), await intent(c)]).toEqual([0, [], 'failed']);
        h.between = null;
        expect(await run(c)).toBe(outcome);
      } finally { await restore(); }
    });
    it('the opt-out of Instagram stops it there, and that of WhatsApp does not', async () => {
      const c = await waiting({ channel: 'instagram' }), other = await waiting({ channel: 'instagram' });
      await contact('instagram_opted_out_at=now()')(c);
      await contact('opted_out_at=now()')(other);
      expect([await run(c), await run(other)]).toEqual(['contact', 'sent']);
    });
    it('waits for an answer that is being stored right now', async () => {
      const c = await waiting(), other = await fixtureOwnerPool().connect();
      try {
        await other.query('BEGIN');
        await other.query('UPDATE conversations SET updated_at=now() WHERE id=$1', [c.id]);
        await other.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'bot','text','secret-words','sent')", [a.accountId, c.id]);
        const outcome = run(c);
        await new Promise((done) => setTimeout(done, 700));
        expect(provider).not.toHaveBeenCalled();
        await other.query('COMMIT');
        expect(await outcome).toBe('answered');
      } finally { await other.query('ROLLBACK'); other.release(); }
      expect([provider.mock.calls.length, await claims(c)]).toEqual([0, []]);
    });
    it('up to an hour after the workspace’s minutes it still goes, whatever they are', async () => {
      expect(await run(await waiting({ age: '69 minutes' }))).toBe('sent');
      await configure({ wait_reply_minutes: 720 });
      expect([await run(await waiting({ age: '779 minutes' })), await run(await waiting({ age: '781 minutes' }))]).toEqual(['sent', 'too_late']);
    });
    it('a failed answer is none, and a later wait needs its own setting', async () => {
      const c = await waiting();
      await says(c.id, 'agent', '1 minute', { status: 'failed' });
      expect(await run(c)).toBe('sent');
      const later = await waiting();
      await says(later.id, 'agent', '2 hours');
      await configure({ wait_reply_later_in_chat: true });
      expect(await run(later)).toBe('sent');
    });
    it('a campaign message that kept the chat down (backlog 71) is no answer, any other campaign message is', async () => {
      const campaign = (c: Chat, payload: object) => says(c.id, 'bot', '1 minute', { content_type: 'template', interactive_payload: { broadcast_id: randomUUID(), ...payload } });
      const [kept, moved] = [await waiting(), await waiting()];
      await campaign(kept, { quiet: true });
      await campaign(moved, {});
      expect([await run(kept), await run(moved)]).toEqual(['sent', 'answered']);
    });
    it('a message of another workspace is not found', async () => {
      const c = await waiting();
      expect(await runWaitReply(pair.b.accountId, { conversationId: c.id, messageId: c.message })).toBe('gone');
      await expect(runWaitReply(a.accountId, { conversationId: c.id, messageId: 'x' })).rejects.toThrow('Invalid wait reply job contract');
    });
  });

  describe('sooner when nobody is online', () => {
    it('goes after two minutes, and not while somebody is there: then the full wait counts', async () => {
      await configure({ wait_reply_sooner_when_offline: true });
      const alone = await waiting({ age: '3 minutes' }), early = await waiting({ age: '1 minute' });
      expect([await run(alone), await run(early)]).toEqual(['sent', 'too_early']);
      await online(agent);
      const c = await waiting({ age: '3 minutes' });
      expect(await run(c)).toBe('too_early');
      expect(await run(c)).toBe('too_early');
      // One more look, at the workspace's minutes.
      expect(await jobs(c.message)).toMatchObject([{ dedupe_key: `wait-reply:${c.message}:10`, after: 10 }]);
      // Seen too long ago: not online. A viewer never answers.
      await q("UPDATE member_presence SET last_seen_at=now()-interval '5 minutes' WHERE account_id=$1", [a.accountId]);
      await online(viewer);
      expect(await run(c)).toBe('sent');
    });
    it('without the setting nobody online changes nothing', async () => {
      const c = await waiting({ age: '3 minutes' });
      expect(await run(c)).toBe('too_early');
      expect(await jobs(c.message)).toHaveLength(1);
    });
  });

  describe('no loops', () => {
    it('one until a person answers, and at most one in 12 hours', async () => {
      await configure({ wait_reply_later_in_chat: true });
      const c = await waiting();
      expect(await run(c)).toBe('sent');
      await q("UPDATE messages SET created_at=now()-CASE sender_type WHEN 'bot' THEN interval '13 hours' ELSE interval '14 hours' END WHERE conversation_id=$1", [c.id]);
      // Another bot answers our text: no second one, also not after the 12 hours, while no person wrote.
      const next = await says(c.id, 'customer', '30 minutes');
      expect(await run(c, next)).toBe('already');
      await q("UPDATE away_message_sends SET sent_at=now()-interval '13 hours' WHERE conversation_id=$1", [c.id]);
      expect(await run(c, next)).toBe('already');
      await says(c.id, 'agent', '1 hour');
      await q("UPDATE away_message_sends SET sent_at=now()-interval '11 hours' WHERE conversation_id=$1", [c.id]);
      expect(await run(c, next)).toBe('already');
      await q("UPDATE away_message_sends SET sent_at=now()-interval '13 hours' WHERE conversation_id=$1", [c.id]);
      expect(await run(c, next)).toBe('sent');
      expect(provider).toHaveBeenCalledTimes(2);
    });
    it('two messages of one chat and two runs of one job at once send one text', async () => {
      const c = await waiting(), second = await says(c.id, 'customer', '29 minutes');
      provider.mockImplementation(async (url) => { await new Promise((done) => setTimeout(done, 150)); return accepted(url); });
      const outcomes = await Promise.all([run(c), run(c), run(c, second), run(c, second)]);
      expect(outcomes.filter((x) => x === 'sent')).toHaveLength(1);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await bots(c)).toHaveLength(1);
    });
  });

  describe('double sends', () => {
    it('a worker that stopped after the claim sends once later; one that stopped in the send never does', async () => {
      const claimed = await waiting(), sending = await waiting();
      for (const c of [claimed, sending]) await q('INSERT INTO away_message_sends(account_id,conversation_id,window_key) VALUES($1,$2,$3)', [a.accountId, c.id, `wait:${c.message}`]);
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [a.accountId, `${a.accountId}:wait-reply:${sending.message}`]);
      expect([await run(claimed), await run(claimed), await run(sending)]).toEqual(['sent', 'handled', 'handled']);
      expect(provider).toHaveBeenCalledTimes(1);
    });
    it.each(['whatsapp', 'instagram'])('an unclear send on %s waits for review and is never repeated', async (channel) => {
      const c = await waiting({ channel });
      provider.mockRejectedValue(new Error('socket hang up'));
      expect(await run(c)).toBe('unclear');
      const calls = provider.mock.calls.length;
      expect([await intent(c), await claims(c)]).toEqual(['unknown', [`wait:${c.message}`]]);
      provider.mockImplementation(accepted);
      expect(await run(c)).toBe('handled');
      expect(await run(c, await says(c.id, 'customer', '20 minutes'))).toBe('already');
      expect(provider).toHaveBeenCalledTimes(calls);
      const item = (await listNeedsReview(owner.context as never, { pageSize: 50 })).items.find((i) => i.conversation_id === c.id);
      expect(item).toMatchObject({ conversation_id: c.id });
    });
    it('a refused send left nothing: the claim is given back and nobody tries again by itself', async () => {
      const c = await waiting();
      provider.mockResolvedValue(json(400, { error: { message: 'no', code: 100 } }));
      expect(await run(c)).toBe('not_sent');
      expect([await intent(c), await claims(c)]).toEqual(['failed', []]);
    });
    it('two contacts merged between the claim and the send: it does not go to the old chat, and once to the kept one', async () => {
      const c = await waiting(), kept = await waiting({ age: '40 minutes' });
      const phone = (await q('SELECT phone FROM contacts WHERE id=$1', [kept.contact]))[0].phone as string;
      h.last = async () => {
        h.last = null;
        expect(await claims(c)).toEqual([`wait:${c.message}`]);
        await q("UPDATE contacts SET phone='' WHERE id=$1", [c.contact]);
        await mergeContacts(admin.context as never, kept.contact, c.contact);
      };
      // Nothing left: the claim, which moved with the chat, is given back and the job tries again.
      await expect(run(c)).rejects.toThrow('The holding reply is no longer due');
      expect([provider.mock.calls.length, await claims(c), await claims(kept), await intent(c)]).toEqual([0, [], [], 'failed']);
      expect([await run(c), await run(c)]).toEqual(['sent', 'handled']);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(String(provider.mock.calls[0][1]?.body)).toContain(phone.slice(1));
      expect([await bots(kept), await claims(kept)]).toEqual([[{ content_text: TEXT, interactive_payload: { holding: true }, status: 'sent' }], [`wait:${c.message}`]]);
    });
    it('a failure before the send is tried again and then sends once', async () => {
      const c = await waiting();
      h.between = async () => { throw new Error('database gone'); };
      await expect(run(c)).rejects.toThrow('The holding reply could not be prepared');
      expect([provider.mock.calls.length, await claims(c)]).toEqual([0, []]);
      h.between = null;
      expect([await run(c), await run(c)]).toEqual(['sent', 'handled']);
      expect(provider).toHaveBeenCalledTimes(1);
    });
  });

  describe('the job', () => {
    it.each(['whatsapp', 'instagram'] as const)('a customer message on %s queues one look after the wait, holding ids only', async (channel) => {
      const c = await waiting({ channel });
      const receive = async () => {
        const { messageId } = await ingestInboundMessage({ accountId: a.accountId, userId: owner.userId, contactId: c.contact, conversationId: c.id, metaMessageId: `${channel === 'instagram' ? 'mid' : 'wamid'}.${randomUUID()}`,
          contentType: 'text', contentText: 'secret-words, is it in stock?', mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false });
        const { payload } = (await q('SELECT payload FROM jobs WHERE dedupe_key=$1', [`inbound:${messageId}`]))[0];
        await processInboundActions(payload);
        await processInboundActions(payload);
        return messageId as string;
      };
      const id = await receive();
      expect(await jobs(id)).toEqual([{ dedupe_key: `wait-reply:${id}`, payload: { conversationId: c.id, messageId: id }, after: 10 }]);
      await configure({ wait_reply_sooner_when_offline: true });
      expect((await jobs(await receive()))[0].after).toBe(2);
      vi.stubEnv('INBOX_WAIT_REPLY_ENABLED', '');
      expect(await jobs(await receive())).toEqual([]);
    });
    it('is not queued for a channel that is off, a sticker or a message of another workspace', async () => {
      const sticker = await waiting({ message: { content_type: 'image', content_text: null, media_type: 'image/webp' } }), c = await waiting();
      expect([await queueWaitReply(a.accountId, sticker.message), await queueWaitReply(pair.b.accountId, c.message)]).toEqual([false, false]);
      await configure({ wait_reply_whatsapp_enabled: false });
      expect(await queueWaitReply(a.accountId, c.message)).toBe(false);
    });
  });
});
