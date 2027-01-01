// v1.5-a on PostgreSQL: who can read a voice note's text, one job per note, deletion, search, metering and the switch off.
// Webhooks run through the real worker entry points; only Meta and the speech provider are fakes.
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { withJobScope } from '@/lib/jobs/scope';
import { listInboxConversations } from '@/lib/inbox/conversation-list';
import { parseListQuery } from '@/lib/inbox/inbox-filters';
import { parseInboxSearchParams, searchInboxMessages } from '@/lib/inbox/search';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyCustomerRevoke } from '@/lib/whatsapp/message-revoke';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { resolveInboundIdentity } from '@/lib/whatsapp/wa-identity';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { translateTranscript } from '../assist/translate';
import { createFakeTransport, setAiTransportForTests, type FakeTransport } from '../providers/fake';
import { enqueueTranscription, enqueueTranscriptionForInbound } from './enqueue';
import { finishTranscript, listConversationTranscripts, messageIsVisible, readVisibleTranscript } from './repo';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();
type Job = Parameters<typeof handleJob>[0];
const SPOKEN = 'please deliver the zanzibar parcel';

describe.skipIf(!databases)('voice note transcripts (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  let fake: FakeTransport;
  const transcribe = vi.fn<NonNullable<FakeTransport['transcribe']>>();
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const member = (user: FixtureUser) => ({ accountId: user.context.accountId, userId: user.userId, role: user.role });
  const voice = async (t: TenantFixture, over: { conversation?: string; url?: string; wamid?: string } = {}) => (await q(
    `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url,message_id) VALUES($1,$2,'customer','audio',$3,$4) RETURNING id`,
    [t.accountId, over.conversation ?? t.conversationId, over.url ?? 'https://lookaside.fbsbx.com/voice', over.wamid ?? `wamid.${randomUUID()}`]))[0].id as string;
  const rowOf = async (messageId: string) => (await q('SELECT * FROM message_transcripts WHERE message_id=$1', [messageId]))[0];
  const jobsOf = (messageId: string) => q("SELECT * FROM jobs WHERE type='ai.transcribe_audio' AND payload->>'messageId'=$1 ORDER BY created_at", [messageId]) as Promise<Job[]>;
  const ask = (t: TenantFixture, messageId: string, requestedBy: string | null = t.users.agent.userId) => enqueueTranscription({ accountId: t.accountId, messageId, requestedBy });
  const ready = async (t: TenantFixture, messageId: string, text = SPOKEN) => {
    expect(await ask(t, messageId)).toBe('queued');
    expect(await finishTranscript(t.accountId, messageId, 1, { status: 'ready', text, language: 'en', provider: 'openai', model: 'm', durationSeconds: 3 })).toBe(true);
  };
  const search = (user: FixtureUser, word: string) => withTenant(user.context, (tx) => searchInboxMessages(tx, member(user), parseInboxSearchParams(new URLSearchParams({ q: word }), user.userId)));
  const listIds = async (user: FixtureUser, word: string) => (await listInboxConversations(user.context, parseListQuery(new URLSearchParams({ q: word })))).conversations.map((c) => c.id);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v15a' });
    ({ a, b } = pair);
    for (const t of [a, b]) await q('INSERT INTO ai_workspace_settings(account_id,transcripts_enabled) VALUES($1,true) ON CONFLICT (account_id) DO UPDATE SET transcripts_enabled=true', [t.accountId]);
  }, 120_000);
  beforeEach(() => {
    for (const [name, value] of Object.entries({ VOICE_TRANSCRIPTS_ENABLED: 'true', AI_ENABLED: '', AI_TRANSCRIBE_PROVIDER: 'openai', AI_TRANSCRIBE_API_KEY: 'test-only-key', AI_TRANSCRIBE_MODEL: 'test-speech' })) vi.stubEnv(name, value);
    transcribe.mockReset().mockResolvedValue({ text: SPOKEN, language: 'en', usage: { promptTokens: 64, completionTokens: 6, totalTokens: 70 }, seconds: 2 });
    fake = { ...createFakeTransport(), transcribe };
    setAiTransportForTests(fake);
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const target = new URL(String(url));
      if (target.hostname === 'graph.facebook.com') return Response.json({ url: 'https://lookaside.fbsbx.com/voice', mime_type: 'audio/ogg' });
      if (target.hostname === 'lookaside.fbsbx.com') return new Response('ID3 synthetic audio');
      throw new Error(`Unexpected request to ${target.hostname}`);
    }));
  });
  afterEach(() => { setAiTransportForTests(null); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('access', () => {
    it('forces RLS, goes with its workspace and message, and the app role only reads', async () => {
      expect(await q("SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE oid='public.message_transcripts'::regclass")).toEqual([{ on: true, forced: true }]);
      expect(await q(`SELECT confrelid::regclass::text AS t, confdeltype AS d, convalidated AS v FROM pg_constraint
        WHERE conrelid='public.message_transcripts'::regclass AND contype='f' ORDER BY 1`)).toEqual([{ t: 'accounts', d: 'c', v: true }, { t: 'messages', d: 'c', v: true }]);
      const id = await voice(a);
      await ready(a, id);
      const { owner } = a.users;
      for (const sql of [
        Prisma.sql`INSERT INTO message_transcripts(account_id,message_id) VALUES(${a.accountId}::uuid,${await voice(a)}::uuid)`,
        Prisma.sql`UPDATE message_transcripts SET text='x' WHERE message_id=${id}::uuid`,
        Prisma.sql`DELETE FROM message_transcripts WHERE message_id=${id}::uuid`,
      ]) await expect(withTenant(owner.context, (tx) => tx.$executeRaw(sql), getPrisma())).rejects.toThrow(/permission denied/);
    });

    it("shows a workspace only its own rows, also to the worker", async () => {
      const id = await voice(a);
      await ready(a, id);
      const count = Prisma.sql`SELECT count(*)::int AS n FROM message_transcripts WHERE message_id=${id}::uuid`;
      for (const client of [getPrisma(), getWorkerPrisma()])
        expect(await withTenant({ accountId: b.accountId, userId: b.users.owner.userId, role: 'owner' }, (tx) => tx.$queryRaw(count), client)).toEqual([{ n: 0 }]);
      expect(await ask(b, id)).toBe('not_audio');
      expect(await finishTranscript(b.accountId, id, 1, { status: 'failed', errorCode: 'timeout' })).toBe(false);
      const { GET } = await import('@/app/api/inbox/transcripts/route');
      const mine = await callRoute(GET, await signedRequest(a.users.viewer, 'GET', `/api/inbox/transcripts?conversation_id=${a.conversationId}`));
      expect((await mine.json()).transcripts).toContainEqual({ message_id: id, status: 'ready', text: SPOKEN, language: 'en', error_code: null });
      const theirs = await callRoute(GET, await signedRequest(b.users.owner, 'GET', `/api/inbox/transcripts?conversation_id=${a.conversationId}`));
      expect([theirs.status, (await theirs.json()).transcripts]).toEqual([200, []]);
    });

    it('hides a chat the agent cannot see from reading, asking, translating and both searches', async () => {
      const word = 'quokka';
      const id = await voice(a);
      await ready(a, id, `about the ${word}`);
      const { agent, admin } = a.users;
      const sees = async (user: FixtureUser) => ({
        list: (await withTenant(user.context, (tx) => listConversationTranscripts(tx, a.accountId, a.conversationId))).some((r) => r.message_id === id),
        ask: await withTenant(user.context, (tx) => messageIsVisible(tx, a.accountId, id)),
        read: (await readVisibleTranscript(member(user), a.conversationId, id)) !== null,
        search: (await search(user, word)).results.length === 1,
        inbox: (await listIds(user, word)).length === 1,
      });
      const all = { list: true, ask: true, read: true, search: true, inbox: true };
      const none = { list: false, ask: false, read: false, search: false, inbox: false };
      expect(await sees(agent)).toEqual(all);
      const [{ assigned_agent_id: before }] = await q('SELECT assigned_agent_id FROM conversations WHERE id=$1', [a.conversationId]);
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [a.conversationId, admin.userId]);
      await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [a.accountId]);
      try {
        expect(await sees(agent)).toEqual(none);
        expect(await translateTranscript(member(agent), a.conversationId, id)).toMatchObject({ ok: false, reason: 'not_found' });
        expect(await sees(admin)).toEqual(all);
      } finally {
        await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
        await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [a.conversationId, before]);
      }
      // The message must belong to the named conversation.
      expect(await readVisibleTranscript(member(admin), randomUUID(), id)).toBeNull();
    });
  });

  describe('durability', () => {
    it('writes the row and its job together, once, whoever asks and however often', async () => {
      const id = await voice(a);
      const asked = await Promise.all([enqueueTranscriptionForInbound(a.accountId, id), enqueueTranscriptionForInbound(a.accountId, id), ask(a, id)]);
      expect(asked.filter((r) => r === true || r === 'queued')).toHaveLength(1);
      expect(await rowOf(id)).toMatchObject({ status: 'pending', requests: 1 });
      expect((await jobsOf(id)).map((j) => [j.payload, j.max_attempts])).toEqual([[{ messageId: id, conversationId: a.conversationId, request: 1 }, 3]]);
    });

    it("counts a note a member asked for toward their own limit, and one that came in by itself toward nobody's (backlog 367)", async () => {
      vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', 'true');
      const agent = a.users.agent.userId;
      const whose = async (job: Job) => (await q("SELECT requested_by FROM usage_events WHERE account_id=$1 AND metric='ai_tokens' AND source_key LIKE $2", [a.accountId, `%${(job as { id: string }).id}%`])).map((r) => r.requested_by);
      const asked = await voice(a), over = await voice(a), automatic = await voice(a);
      await ask(a, asked);
      const [first] = await jobsOf(asked);
      await handleJob(first);
      expect([(await rowOf(asked)).status, await whose(first)]).toEqual(['ready', [agent]]);
      await q('INSERT INTO ai_member_limits(account_id,user_id,monthly_tokens) VALUES($1,$2,1)', [a.accountId, agent]);
      try {
        await ask(a, over);
        await enqueueTranscriptionForInbound(a.accountId, automatic);
        const [refused] = await jobsOf(over), [own] = await jobsOf(automatic);
        await handleJob(refused);
        expect(await rowOf(over)).toMatchObject({ status: 'failed', error_code: 'member_limit' });
        await handleJob(own);
        expect([(await rowOf(automatic)).status, await whose(own)]).toEqual(['ready', [null]]);
        expect(transcribe).toHaveBeenCalledTimes(2);
      } finally {
        await q('DELETE FROM ai_member_limits WHERE account_id=$1', [a.accountId]);
      }
    });

    it("refuses Try again over the member's own limit before it uses up a request (backlog 367)", async () => {
      vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', 'true');
      const { POST } = await import('@/app/api/inbox/transcripts/[messageId]/route');
      const press = async (messageId: string, user = a.users.agent) => {
        const res = await callRoute(POST, await signedRequest(user, 'POST', `/api/inbox/transcripts/${messageId}`), { messageId });
        return [res.status, (await res.json()).code];
      };
      const failed = await voice(a), fresh = await voice(a), done = await voice(a);
      await ask(a, failed);
      await finishTranscript(a.accountId, failed, 1, { status: 'failed', errorCode: 'member_limit' });
      await ready(a, done);
      await q('INSERT INTO ai_member_limits(account_id,user_id,monthly_tokens) VALUES($1,$2,1)', [a.accountId, a.users.agent.userId]);
      try {
        for (let i = 0; i < 6; i++) expect(await press(failed)).toEqual([402, 'member_limit']);
        expect(await press(fresh)).toEqual([402, 'member_limit']);
        expect([await rowOf(failed), (await jobsOf(failed)).length]).toMatchObject([{ status: 'failed', error_code: 'member_limit', requests: 1 }, 1]);
        expect([await rowOf(fresh), await jobsOf(fresh)]).toEqual([undefined, []]);
        // Nothing to queue: no limit is needed. Another member has room.
        expect(await press(done)).toEqual([200, undefined]);
        expect(await press(fresh, a.users.admin)).toEqual([202, undefined]);
        await q('UPDATE ai_member_limits SET monthly_tokens=1000000 WHERE account_id=$1', [a.accountId]);
        expect(await press(failed)).toEqual([202, undefined]);
        expect(await rowOf(failed)).toMatchObject({ status: 'pending', requests: 2 });
      } finally {
        await q('DELETE FROM ai_member_limits WHERE account_id=$1', [a.accountId]);
      }
    });

    it('writes one note out and charges once, also when the finished job runs again', async () => {
      const id = await voice(a);
      expect(await enqueueTranscriptionForInbound(a.accountId, id)).toBe(true);
      const [job] = await jobsOf(id);
      await handleJob(job);
      expect(await rowOf(id)).toMatchObject({ status: 'ready', text: SPOKEN, language: 'en', provider: 'openai', model: 'test-speech', duration_seconds: 2, requested_by: null });
      await handleJob(job);
      expect(transcribe).toHaveBeenCalledOnce();
      // The worker died after the provider answered: the replay pays nothing more.
      await q("UPDATE message_transcripts SET status='pending', text=NULL WHERE message_id=$1", [id]);
      await handleJob(job);
      expect(await rowOf(id)).toMatchObject({ status: 'ready' });
      expect(await q(`SELECT mode, key_source, cost_micro_usd, total_tokens FROM ai_usage_log WHERE account_id=$1 AND source_key LIKE $2`, [a.accountId, `%${(job as { id: string }).id}%`]))
        .toEqual([{ mode: 'transcribe', key_source: 'platform', cost_micro_usd: null, total_tokens: 70 }]);
    });

    it('lets staff ask again after a failure, five times in all', async () => {
      const id = await voice(a);
      expect(await ask(a, id)).toBe('queued');
      for (let request = 1; request <= 5; request++) {
        expect(await ask(a, id)).toBe('exists');
        expect(await finishTranscript(a.accountId, id, request, { status: 'failed', errorCode: 'unavailable' })).toBe(true);
        expect(await ask(a, id, null)).toBe('exists');
        expect(await ask(a, id)).toBe(request < 5 ? 'queued' : 'limit');
      }
      expect(await jobsOf(id)).toHaveLength(5);
    });

    it('frees a note whose worker died, and the old job can no longer write to it', async () => {
      const id = await voice(a);
      await ask(a, id);
      await q("UPDATE message_transcripts SET updated_at=now() - interval '31 minutes' WHERE message_id=$1", [id]);
      const list = await withTenant(a.users.agent.context, (tx) => listConversationTranscripts(tx, a.accountId, a.conversationId));
      expect(list.find((r) => r.message_id === id)).toMatchObject({ status: 'failed', error_code: 'timeout' });
      expect(await ask(a, id)).toBe('queued');
      expect(await finishTranscript(a.accountId, id, 1, { status: 'failed', errorCode: 'timeout' })).toBe(false);
      expect(await rowOf(id)).toMatchObject({ status: 'pending', requests: 2 });
    });

    it('takes only customer voice notes, and the database refuses impossible rows', async () => {
      const id = await voice(a);
      await q("UPDATE messages SET sender_type='agent' WHERE id=$1", [id]);
      expect(await ask(a, id)).toBe('not_audio');
      expect(await ask(a, a.messageId)).toBe('not_audio');
      const other = await voice(a);
      for (const values of ["'ready',NULL", "'pending','text'", `'ready','${'x'.repeat(20_001)}'`, "'done',NULL"])
        await expect(q(`INSERT INTO message_transcripts(account_id,message_id,status,text) VALUES($1,$2,${values})`, [a.accountId, other])).rejects.toThrow(/check constraint/);
      for (const mode of ['transcribe', 'rewrite', 'embedding', 'auto_reply']) await q("INSERT INTO ai_usage_log(account_id,mode,provider,model) VALUES($1,$2,'openai','m')", [b.accountId, mode]);
      await expect(q("INSERT INTO ai_usage_log(account_id,mode,provider,model) VALUES($1,'speech','openai','m')", [b.accountId])).rejects.toThrow(/ai_usage_log_mode_check/);
    });
  });

  describe('deletion', () => {
    const chat = async () => {
      const phone = `9194${String(Date.now()).slice(-8)}${Math.floor(Math.random() * 10)}`;
      const [contact] = await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [a.accountId, a.users.owner.userId, phone, 'Voice test']);
      const [conversation] = await q("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status) VALUES($1,$2,$3,$4,'open') RETURNING id", [a.accountId, a.users.owner.userId, contact.id, a.whatsappConfigId]);
      return { contact: contact.id as string, conversation: conversation.id as string, phone };
    };

    it('goes with its message, its conversation and an erased contact', async () => {
      const c = await chat();
      const [first, second] = [await voice(a, c), await voice(a, c)];
      await ready(a, first);
      await ready(a, second);
      await q('DELETE FROM messages WHERE id=$1', [first]);
      expect(await rowOf(first)).toBeUndefined();
      await q('DELETE FROM conversations WHERE id=$1', [c.conversation]);
      expect(await rowOf(second)).toBeUndefined();
      const d = await chat();
      const third = await voice(a, d);
      await ready(a, third);
      await runContactErasure(a.accountId, { contactId: d.contact, requestedBy: a.users.owner.userId });
      expect(await rowOf(third)).toBeUndefined();
    });

    it('goes when the customer deletes the voice note, and a job that finishes later writes nothing', async () => {
      vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', 'true');
      const c = await chat();
      const wamid = `wamid.${randomUUID()}`;
      const id = await voice(a, { ...c, wamid });
      await ask(a, id);
      const [job] = await jobsOf(id);
      // The delete notice arrives while the provider is working.
      transcribe.mockImplementationOnce(async () => {
        await applyCustomerRevoke({ accountId: a.accountId, whatsappConfigId: a.whatsappConfigId, originalMessageId: wamid,
          identity: { ...resolveInboundIdentity({ from: c.phone } as never, undefined), waUserId: null }, at: null } as never);
        return { text: SPOKEN, language: 'en', usage: null, seconds: 2 };
      });
      await handleJob(job);
      expect(transcribe).toHaveBeenCalledOnce();
      expect((await q('SELECT deleted_by_customer_at FROM messages WHERE id=$1', [id]))[0].deleted_by_customer_at).not.toBeNull();
      expect(await rowOf(id)).toBeUndefined();
      expect(await ask(a, id)).toBe('not_audio');
      await handleJob(job);
      expect(transcribe).toHaveBeenCalledOnce();
    });
  });

  describe('search', () => {
    it('finds a spoken word with a snippet, in its own workspace, and nothing with the switch off', async () => {
      const id = await voice(a);
      await ready(a, id, 'the marmalade order is late');
      const { agent } = a.users;
      expect((await search(agent, 'marmalade')).results).toMatchObject([{ message_id: id, snippet: expect.stringContaining('marmalade') }]);
      expect((await search(b.users.owner, 'marmalade')).results).toEqual([]);
      expect(await listIds(agent, 'marmalade')).toEqual([a.conversationId]);
      expect((await listInboxConversations(agent.context, parseListQuery(new URLSearchParams()))).features).toMatchObject({ voice_transcripts: true });
      vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', '');
      expect((await search(agent, 'marmalade')).results).toEqual([]);
      expect(await listIds(agent, 'marmalade')).toEqual([]);
      expect((await listInboxConversations(agent.context, parseListQuery(new URLSearchParams()))).features ?? {}).not.toHaveProperty('voice_transcripts');
    });

    it('finds typed and spoken words together, newest first, page by page and inside the dates', async () => {
      const note = await voice(a);
      await ready(a, note, 'where is my persimmon crate');
      const typed = async (text: string, minutes: number) => (await q(
        `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text',$3,now() - $4 * interval '1 minute') RETURNING id`,
        [a.accountId, a.conversationId, text, minutes]))[0].id as string;
      const recent = await typed('the persimmon is here', 10);
      const old = await typed('one persimmon please', 60 * 24 * 10);
      await typed('nothing to see', 1);
      const { agent } = a.users;
      const ids = async (params: Record<string, string>) => {
        const out = await withTenant(agent.context, (tx) => searchInboxMessages(tx, member(agent), parseInboxSearchParams(new URLSearchParams({ q: 'persimmon', ...params }), agent.userId)));
        return { ids: out.results.map((r) => r.message_id), next: out.next_cursor };
      };
      expect((await ids({})).ids).toEqual([note, recent, old]);
      const first = await ids({ limit: '1' });
      expect(first.ids).toEqual([note]);
      expect((await ids({ limit: '2', cursor: first.next! })).ids).toEqual([recent, old]);
      expect((await ids({ from: new Date(Date.now() - 86_400_000).toISOString() })).ids).toEqual([note, recent]);
    });
  });

  it('translates a long transcript whole, on the translate feature', async () => {
    const id = await voice(a);
    const text = `start ${'word '.repeat(2_000)}finish`;
    await ready(a, id, text);
    await q('UPDATE ai_workspace_settings SET translation_enabled=true WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
    await q("INSERT INTO ai_configs(account_id,provider,model,api_key,is_active) VALUES($1,'openai','gpt-x',$2,true)", [a.accountId, encrypt('test-only-key')]);
    const chatCall = vi.spyOn(fake, 'chat').mockResolvedValue({ text: JSON.stringify({ translation: 'inicio fin' }), usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 } } as never);
    expect(await translateTranscript(member(a.users.agent), a.conversationId, id)).toMatchObject({ ok: true, text: 'inicio fin' });
    const sent = JSON.stringify(chatCall.mock.calls[0][0]);
    expect(sent).toContain('start word');
    expect(sent).toContain('word finish');
  });

  describe('an inbound voice note through the worker', () => {
    const receive = async () => {
      const phoneNumberId = `76${Date.now()}`;
      await q('UPDATE whatsapp_config SET access_token=$2, phone_number_id=$3 WHERE id=$1', [a.whatsappConfigId, encrypt('test-only-token'), phoneNumberId]);
      const from = `9193${String(Date.now()).slice(-8)}`;
      const wamid = `wamid.${randomUUID()}`;
      const body = { entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId, display_phone_number: '15550001111' },
        contacts: [{ wa_id: from, profile: { name: 'Voice test' } }],
        messages: [{ from, id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), type: 'audio', audio: { id: '123456', mime_type: 'audio/ogg; codecs=opus', voice: true } }],
      } }] }] } as unknown as Parameters<typeof processWebhook>[0];
      await processWebhook(body);
      const [message] = await q('SELECT id, content_type, media_url FROM messages WHERE message_id=$1', [wamid]);
      expect(message).toMatchObject({ content_type: 'audio', media_url: '/api/whatsapp/media/123456' });
      const actions = await q("SELECT * FROM jobs WHERE tenant_id=$1 AND payload->>'messageId'=$2 AND type<>'ai.transcribe_audio'", [a.accountId, message.id]) as Job[];
      expect(actions).not.toEqual([]);
      // Twice: a lease that ran out gives the same event to a second worker.
      for (let i = 0; i < 2; i++) for (const job of actions) await withJobScope({ accountId: a.accountId, role: 'owner' }, () => handleJob(job));
      return message.id as string;
    };
    const stages = (id: string) => q("SELECT stage FROM inbound_action_steps WHERE message_id=$1 AND stage='ai_transcribe'", [id]);

    it('is queued once and written out from the Meta media id', async () => {
      const id = await receive();
      expect(await stages(id)).toHaveLength(1);
      const queued = await jobsOf(id);
      expect(queued).toHaveLength(1);
      await handleJob(queued[0]);
      expect(await rowOf(id)).toMatchObject({ status: 'ready', text: SPOKEN });
    });

    it('leaves no trace with the switch off or the workspace off', async () => {
      const usage = async () => (await q("SELECT count(*)::int AS n FROM ai_usage_log WHERE account_id=$1 AND mode='transcribe'", [a.accountId]))[0].n;
      const before = await usage();
      vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', '');
      const id = await receive();
      expect([await stages(id), await jobsOf(id), await rowOf(id), await usage()]).toEqual([[], [], undefined, before]);
      vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', 'true');
      await q('UPDATE ai_workspace_settings SET transcripts_enabled=false WHERE account_id=$1', [a.accountId]);
      const second = await receive();
      expect([await jobsOf(second), await rowOf(second)]).toEqual([[], undefined]);
      expect(transcribe).not.toHaveBeenCalled();
    });
  });
});
