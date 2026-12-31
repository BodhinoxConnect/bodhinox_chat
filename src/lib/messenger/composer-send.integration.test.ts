// Answering a Messenger chat by hand (v2.3-f) through the real send route on PostgreSQL. Meta and the file storage are stubbed.
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));
const storage = vi.hoisted(() => ({ size: 1000 }));
vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-s3')>()),
  S3Client: class { async send() { return { ContentRange: `bytes 0-63/${storage.size}`, Body: { transformToByteArray: async () => new Uint8Array(64) } }; } },
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async (_c: unknown, command: { input: { Key: string } }, options: { expiresIn: number }) =>
  `https://files.example.test/${command.input.Key}?expires=${options.expiresIn}` }));

import { POST as pageWebhook } from '@/app/api/meta/page-webhook/route';
import { POST as send } from '@/app/api/whatsapp/send/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { dispatchOnceOrUncertain } from '@/lib/jobs/dispatch';
import { mediaObjectUrl } from '@/lib/storage/client';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { processMessengerWebhookJob } from './process-webhook';
import { sendMessengerMessage } from './sender';

const APP = '1659296118988721', SECRET = 'test-only-secret', TOKEN = 'EAAG-test-only', HOUR = 3_600_000;
const digits = () => String(randomInt(1e11, 9e11));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe.skipIf(!fixtureDatabaseUrls())('answering a Messenger chat on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture;
  /** New for each test: Facebook's Page id and our row, the person, their contact and chat, and their first message. */
  let page = '', row = '', psid = '', contact = '', chat = '', first = '', firstMid = '';
  let logs: ReturnType<typeof vi.spyOn>[] = [];
  const calls: { url: string; auth: string; body: Record<string, unknown> }[] = [];
  /** What Meta does with a send. */
  let meta: () => Promise<Response> | Response;
  const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
  const post = async (more: Record<string, unknown> = {}, user: FixtureUser = a.users.agent) => {
    const res = await callRoute(send, await signedRequest(user, 'POST', '/api/whatsapp/send', { conversation_id: chat, message_type: 'text', content_text: 'private words', ...more }));
    return { ...(await res.json()), status: res.status } as Record<string, unknown> & { status: number };
  };
  const answers = () => q<{ id: string; status: string; message_id: string | null; content_type: string; content_text: string | null; media_url: string | null; reply_to_message_id: string | null; interactive_payload: unknown }>(
    "SELECT * FROM messages WHERE conversation_id=$1 AND sender_type='agent' ORDER BY arrival_sequence", [chat]);
  const intents = () => q<{ key: string; status: string; result: unknown }>('SELECT substr(idempotency_key, 38) AS key, status, result FROM outbound_intents WHERE account_id=$1', [a.accountId]);
  const pageRow = async () => (await q<{ status: string; last_error_code: string | null }>('SELECT status, last_error_code FROM messenger_pages WHERE id=$1', [row]))[0];
  const refusedBefore = async (answer: Record<string, unknown>, status: number, error: string) => {
    expect(answer).toEqual({ status, error });
    expect([await answers(), await intents(), calls]).toEqual([[], [], []]);
  };
  const metaRefuses = (code: number, subcode?: number, status = 400) => { meta = () => json({ error: { code, error_subcode: subcode, message: `private words about ${psid}`, fbtrace_id: 'trace' } }, status); };
  /** Meta's echo of the answer through the real webhook and its job. Without our app id: ours is dropped before it is stored. */
  const echo = async (mid: string) => {
    const raw = JSON.stringify({ object: 'page', entry: [{ id: page, time: Date.now(), messaging: [{ sender: { id: page }, recipient: { id: psid }, timestamp: Date.now(),
      message: { is_echo: true, mid, text: 'private words' } }] }] });
    expect((await pageWebhook(new Request('http://localhost/api/meta/page-webhook', { method: 'POST', body: raw,
      headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}` } }))).status).toBe(200);
    for (const { id } of await q<{ id: string }>("SELECT id::text AS id FROM webhook_receipts WHERE provider='meta_messenger' AND status='pending' AND payload->>'pageId'=$1", [page]))
      await processMessengerWebhookJob({ receiptId: id });
  };
  const upload = async (name: string, type: string, tenant = a, size = 1000) => {
    const key = `account-${tenant.accountId}/${randomUUID()}-${name}`;
    await q('INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,$2,$3,$4,$5)', [tenant.accountId, 'chat-media', key, type, size]);
    return { key, url: mediaObjectUrl('chat-media', key) };
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'messenger-send' });
    a = pair.a;
  }, 120_000);
  beforeEach(async () => {
    for (const [key, value] of Object.entries({ MESSENGER_ENABLED: 'true', MESSENGER_HUMAN_AGENT_ENABLED: '', META_APP_ID: APP, META_APP_SECRET_PRIMARY: SECRET, META_APP_SECRET: SECRET,
      META_ADS_ENABLED: '', S3_ENDPOINT: 'https://s3.example.test', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' })) vi.stubEnv(key, value);
    calls.length = 0;
    storage.size = 1000;
    let sent = 0;
    meta = () => json({ recipient_id: psid, message_id: `m_${page}_${++sent}` });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.endsWith(`/${page}/messages`)) throw new Error('unexpected call');
      calls.push({ url, auth: new Headers(init?.headers).get('authorization') ?? '', body: JSON.parse(String(init?.body)) });
      return meta();
    }));
    logs = (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    await q('DELETE FROM outbound_intents WHERE account_id=$1', [a.accountId]);
    [page, psid] = [digits(), digits()];
    firstMid = `m_in_${psid}`;
    const one = async (sql: string, args: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text AS id`, args))[0].id;
    row = await one("INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status) VALUES($1,$2,'Shop',$3,ARRAY['pages_messaging'],'active')", [a.accountId, page, encrypt(TOKEN)]);
    contact = await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'',NULL)", [a.accountId, a.users.owner.userId]);
    await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id) VALUES($1,$2,'messenger',$3,$4)", [a.accountId, contact, row, psid]);
    chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id) VALUES($1,$2,$3,'messenger',$4)", [a.accountId, a.users.owner.userId, contact, row]);
    first = await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,now()-interval '1 hour')", [a.accountId, chat, firstMid]);
  });
  const customerWrote = (msAgo: number) => q('UPDATE messages SET created_at=now()-make_interval(secs => $2) WHERE id=$1', [first, msAgo / 1000]);
  afterEach(() => {
    const written = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    for (const log of logs) log.mockRestore();
    expect(written).not.toMatch(new RegExp(`${psid}|${page}|${chat}|EAAG|private words`));
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    if (pair) {
      await q("DELETE FROM jobs WHERE type='messenger.webhook' OR tenant_id=ANY($1::uuid[])", [[pair.a.accountId, pair.b.accountId]]);
      await q("DELETE FROM webhook_receipts WHERE provider='meta_messenger'");
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('sends a text once, keeps the mid, takes the chat and quotes a message of it', async () => {
    const answer = await post({ reply_to_message_id: first });
    const [message, ...more] = await answers();
    expect(answer).toEqual({ status: 200, success: true, message_id: message.id, provider_message_id: `m_${page}_1` });
    expect([message, more]).toMatchObject([{ status: 'sent', message_id: `m_${page}_1`, content_text: 'private words', reply_to_message_id: first, interactive_payload: null }, []]);
    expect(calls).toMatchObject([{ auth: `Bearer ${TOKEN}`, body: { recipient: { id: psid }, messaging_type: 'RESPONSE', reply_to: { mid: firstMid }, message: { text: 'private words' } } }]);
    expect(await intents()).toEqual([{ key: `msgr_send:${message.id}`, status: 'accepted', result: { messageId: `m_${page}_1` } }]);
    expect((await q('SELECT last_message_text, assigned_agent_id, bot_paused FROM conversations WHERE id=$1', [chat]))[0])
      .toEqual({ last_message_text: 'private words', assigned_agent_id: a.users.agent.userId, bot_paused: true });
  });

  it('ends the flow that was waiting in this chat, as on WhatsApp and Instagram, and no other; a refused answer does not', async () => {
    const one = async (sql: string, args: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text AS id`, args))[0].id;
    const flow = await one("INSERT INTO flows(account_id,user_id,name,trigger_type,channel_scope) VALUES($1,$2,'Flow','manual','messenger')", [a.accountId, a.users.owner.userId]);
    const elsewhere = await one("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)", [a.accountId, a.users.owner.userId, contact, a.whatsappConfigId]);
    for (const conversation of [chat, elsewhere])
      await q("INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status) VALUES($1,$2,$3,$4,$5,'active')", [a.accountId, flow, a.users.owner.userId, contact, conversation]);
    const run = async (conversation: string) => (await q('SELECT status, end_reason FROM flow_runs WHERE conversation_id=$1', [conversation]))[0];
    metaRefuses(100);
    expect((await post()).status).not.toBe(200);
    expect(await run(chat)).toMatchObject({ status: 'active' });
    meta = () => json({ message_id: `m_${page}_ok` });
    expect((await post()).status).toBe(200);
    expect([await run(chat), await run(elsewhere)]).toMatchObject([{ status: 'paused_by_agent', end_reason: 'agent_replied' }, { status: 'active' }]);
  });

  it('after 24 hours nothing is recorded; an answer from the Page inbox does not open the window', async () => {
    await customerWrote(24 * HOUR);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_payload) VALUES($1,$2,'agent','text','x','m_page','{\"messenger\":{\"external_echo\":true}}')", [a.accountId, chat]);
    expect(await post()).toEqual({ status: 409, error: 'messenger_window_closed' });
    expect([(await answers()).length, await intents(), calls]).toEqual([1, [], []]);
    await customerWrote(24 * HOUR - 60_000);
    expect((await post()).status).toBe(200);
  });

  it('Human Agent answers until 7 days with its tag, only while it is switched on', async () => {
    await customerWrote(6 * 24 * HOUR);
    await refusedBefore(await post(), 409, 'messenger_window_closed');
    vi.stubEnv('MESSENGER_HUMAN_AGENT_ENABLED', 'true');
    expect((await post()).status).toBe(200);
    expect(calls[0].body).toMatchObject({ messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' });
    await customerWrote(7 * 24 * HOUR);
    expect(await post()).toEqual({ status: 409, error: 'messenger_window_closed' });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['a lost connection', () => { throw new TypeError('fetch failed'); }],
    ["Meta's own fault", () => json({ error: { code: 2, message: 'private words' } }, 500)],
    ['an answer without a message id', () => json({ recipient_id: '1' })],
  ])('%s is unknown and is never sent again', async (_name, outcome) => {
    meta = outcome;
    const request = { client_request_id: randomUUID() };
    const answer = await post(request);
    const [message] = await answers();
    expect(answer).toEqual({ status: 409, error: 'delivery_uncertain', message_id: message.id });
    expect(message).toMatchObject({ status: 'unknown', message_id: null });
    meta = () => json({ message_id: 'm_second' });
    expect(await post(request)).toEqual(answer);
    expect([(await answers()).length, calls.length, (await intents()).map((i) => i.status)]).toEqual([1, 1, ['unknown']]);
  });

  it('a clear refusal is a failed message with its reason, also when it is asked again', async () => {
    metaRefuses(551);
    const request = { client_request_id: randomUUID() };
    const answer = await post(request);
    const [message] = await answers();
    expect(answer).toEqual({ status: 409, error: 'recipient_unavailable', message_id: message.id });
    expect(message).toMatchObject({ status: 'failed', message_id: null, interactive_payload: { messenger: { failure: 'recipient_unavailable' } } });
    expect(await post(request)).toEqual(answer);
    expect([calls.length, (await intents()).map((i) => i.status), (await pageRow()).status]).toEqual([1, ['failed'], 'active']);
  });

  it('code 190 marks the token, a missing permission the Page; the next send stops before Meta', async () => {
    metaRefuses(190, 460);
    expect(await post()).toMatchObject({ status: 409, error: 'messenger_token_invalid', message_id: expect.any(String) });
    expect(await pageRow()).toEqual({ status: 'token_invalid', last_error_code: '190:460' });
    expect(await post()).toEqual({ status: 409, error: 'messenger_token_invalid' });
    await q("UPDATE messenger_pages SET status='active' WHERE id=$1", [row]);
    metaRefuses(10, 2018278);
    expect(await post()).toMatchObject({ error: 'messenger_window_closed', message_id: expect.any(String) });
    expect((await pageRow()).status).toBe('active');
    metaRefuses(200, undefined, 403);
    expect(await post()).toMatchObject({ error: 'messenger_permission_missing', message_id: expect.any(String) });
    expect(await pageRow()).toEqual({ status: 'permission_missing', last_error_code: '200' });
    expect(await post()).toEqual({ status: 409, error: 'messenger_permission_missing' });
    expect(calls).toHaveLength(3);
  });

  it('a refused Human Agent tag closes this chat only; a refused token still marks the Page', async () => {
    vi.stubEnv('MESSENGER_HUMAN_AGENT_ENABLED', 'true');
    await customerWrote(3 * 24 * HOUR);
    for (const [code, subcode] of [[10], [200], [10, 1404170]]) {
      metaRefuses(code, subcode, 403);
      expect(await post()).toMatchObject({ status: 409, error: 'messenger_window_closed', message_id: expect.any(String) });
      expect(await pageRow()).toEqual({ status: 'active', last_error_code: null });
    }
    expect((await answers()).map((m) => [m.status, m.interactive_payload])).toEqual(Array(3).fill(['failed', { messenger: { failure: 'messenger_window_closed' } }]));
    expect((await intents()).map((i) => i.status)).toEqual(['failed', 'failed', 'failed']);
    metaRefuses(190);
    expect((await post()).error).toBe('messenger_token_invalid');
    expect((await pageRow()).status).toBe('token_invalid');
  });

  it('a person who may not be written to before the approval of the app does not mark the Page', async () => {
    metaRefuses(200, 2018028);
    expect(await post()).toMatchObject({ status: 409, error: 'recipient_unavailable' });
    expect((await pageRow()).status).toBe('active');
  });

  it('a refused old token does not mark a Page that was connected again meanwhile', async () => {
    metaRefuses(190);
    const refuse = meta;
    meta = async () => { await q('UPDATE messenger_pages SET page_token_enc=$2 WHERE id=$1', [row, encrypt('EAAG-new')]); return refuse(); };
    expect((await post()).error).toBe('messenger_token_invalid');
    expect((await pageRow()).status).toBe('active');
  });

  it("Meta's echo makes no second message, before and after the answer", async () => {
    const mid = `m_${page}_echo`;
    meta = async () => { await echo(mid); expect((await answers()).map((m) => m.status)).toEqual(['sending', 'sent']); return json({ message_id: mid }); };
    const answer = await post();
    expect(answer).toMatchObject({ status: 200, provider_message_id: mid });
    const sent = [{ id: answer.message_id, status: 'sent', message_id: mid, interactive_payload: null }];
    expect(await answers()).toMatchObject(sent);
    expect(await answers()).toHaveLength(1);
    await echo(mid);
    expect(await answers()).toMatchObject(sent);
    expect(await answers()).toHaveLength(1);
  });

  it('an echo that is stored at the same moment never leaves the answer without its mid', async () => {
    for (let round = 0; round < 5; round++) {
      const mid = `m_${page}_race_${round}`;
      let echoed: Promise<void> = Promise.resolve();
      meta = () => { echoed = echo(mid); return json({ message_id: mid }); };
      const answer = await post();
      await echoed;
      expect(answer.status).toBe(200);
      expect((await answers()).filter((m) => m.message_id === mid).map((m) => m.id)).toEqual([answer.message_id]);
    }
  });

  it('an echo waits for the chat before it writes, so the settle of the same message is never blocked by it', async () => {
    const mid = `m_${page}_order`, settling = await fixtureOwnerPool().connect();
    const [{ id }] = await q<{ id: string }>("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'agent','text','x','sending') RETURNING id::text AS id", [a.accountId, chat]);
    try {
      // The settle of composer-send.ts, held between its lock and its write until the echo waits for it.
      await settling.query('BEGIN');
      const [{ pid }] = (await settling.query('SELECT pg_backend_pid() AS pid')).rows;
      await settling.query('SELECT 1 FROM conversations WHERE id=$1 FOR UPDATE', [chat]);
      const echoed = echo(mid).then(() => 'stored', (error: unknown) => String(error));
      await vi.waitFor(async () => expect(await q('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).toHaveLength(1), { timeout: 20_000, interval: 20 });
      // Refused at once, not after the deadlock check, when the echo already holds the mid.
      await settling.query("SET LOCAL lock_timeout='300ms'");
      await settling.query("UPDATE messages SET status='sent', message_id=$2 WHERE id=$1", [id, mid]);
      await settling.query('COMMIT');
      expect(await echoed).toBe('stored');
    } finally {
      await settling.query('ROLLBACK');
      settling.release();
    }
    expect((await answers()).map((m) => [m.id, m.message_id])).toEqual([[id, mid]]);
  });

  it('a repeated request is answered for its first message, also without its file, and refused with another quote', async () => {
    const photo = await upload('a.png', 'image/png');
    const request = { client_request_id: randomUUID(), message_type: 'image', content_text: null, media_url: photo.url };
    const answer = await post(request);
    expect(answer.status).toBe(200);
    await q('DELETE FROM media_objects WHERE object_key=$1', [photo.key]);
    expect(await post(request)).toEqual(answer);
    expect(await post({ ...request, reply_to_message_id: first })).toEqual({ status: 400, error: 'invalid_request' });
    expect(calls).toHaveLength(1);
  });

  it('one press on Send that arrives twice sends once', async () => {
    const request = { client_request_id: randomUUID() };
    const both = await Promise.all([post(request), post(request)]);
    const [message, ...more] = await answers();
    expect([more, calls.length, (await intents()).length]).toEqual([[], 1, 1]);
    expect(both.map((r) => r.message_id)).toEqual([message.id, message.id]);
    expect(both.some((r) => r.status === 200)).toBe(true);
    // The slower one may still have found the first on its way: unclear, not failed.
    for (const r of both) if (r.status !== 200) expect(r).toMatchObject({ status: 409, error: 'delivery_uncertain' });
    expect(await post(request)).toMatchObject({ status: 200, message_id: message.id });
    expect(await post({ ...request, content_text: 'other' })).toEqual({ status: 400, error: 'invalid_request' });
    expect((await post({ client_request_id: 'x' })).status).toBe(400);
    expect(calls).toHaveLength(1);
    // Without the id every request is a message of its own.
    await post();
    expect(calls).toHaveLength(2);
  });

  it('a member without the Page gets the answer of an unknown chat', async () => {
    const { userId } = a.users.agent;
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, userId]);
    try {
      const refused = await post();
      expect([refused.status, await answers(), await intents(), calls]).toEqual([404, [], [], []]);
      expect(refused.error).toBe((await post({ conversation_id: randomUUID() })).error);
      const other = pair.b.users.agent;
      expect((await post({}, other)).status).toBe(404);
      await q('INSERT INTO member_channel_grants(account_id,user_id,messenger_page_id) VALUES($1,$2,$3)', [a.accountId, userId, row]);
      expect((await post()).status).toBe(200);
    } finally {
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [a.accountId, userId]);
    }
    expect((await post({}, a.users.viewer)).status).toBe(403);
  });

  it('sends a photo and a file by an address that ends, and stores our own address', async () => {
    const photo = await upload('a.png', 'image/png'), file = await upload('b.pdf', 'application/pdf');
    expect((await post({ message_type: 'image', content_text: null, media_url: photo.url })).status).toBe(200);
    expect((await post({ message_type: 'document', content_text: 'b.pdf', media_url: new URL(file.url, process.env.APP_URL).href })).status).toBe(200);
    const signed = (key: string) => `https://files.example.test/${a.accountId}/chat-media/${key}?expires=900`;
    expect(calls.map((c) => c.body.message)).toEqual([{ attachment: { type: 'image', payload: { url: signed(photo.key) } } }, { attachment: { type: 'file', payload: { url: signed(file.key) } } }]);
    expect((await answers()).map((m) => [m.content_type, m.content_text, m.media_url])).toEqual([['image', null, photo.url], ['document', 'b.pdf', file.url]]);
    expect((await q('SELECT last_message_text FROM conversations WHERE id=$1', [chat]))[0]).toEqual({ last_message_text: '[document]' });
  });

  it('refuses a file that is too large, of another kind, of another workspace or not ours, and words on a photo', async () => {
    const photo = await upload('a.png', 'image/png'), theirs = await upload('b.png', 'image/png', pair.b);
    const image = { message_type: 'image', content_text: null };
    storage.size = 25 * 1024 * 1024 + 1;
    await refusedBefore(await post({ ...image, media_url: photo.url }), 413, 'file_too_large');
    storage.size = 25 * 1024 * 1024;
    for (const media_url of [theirs.url, 'https://example.com/a.png', mediaObjectUrl('chat-media', `account-${a.accountId}/none.png`)])
      await refusedBefore(await post({ ...image, media_url }), 400, 'unsupported_media');
    await refusedBefore(await post({ message_type: 'video', content_text: null, media_url: photo.url }), 400, 'unsupported_media');
    await refusedBefore(await post({ ...image, content_text: 'words', media_url: photo.url }), 400, 'invalid_request');
    expect((await post({ ...image, media_url: photo.url })).status).toBe(200);
  });

  it('refuses a long text, a quote of another chat, a blocked contact, an unlinked person and a disconnected Page before anything is recorded', async () => {
    await refusedBefore(await post({ content_text: 'x'.repeat(2000) }), 400, 'text_too_long');
    await refusedBefore(await post({ reply_to_message_id: a.messageId }), 400, 'invalid_request');
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [contact]);
    await refusedBefore(await post(), 409, 'contact_blocked');
    await q('UPDATE contacts SET blocked_at=NULL WHERE id=$1', [contact]);
    await q("UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL, disconnected_at=now() WHERE id=$1", [row]);
    await refusedBefore(await post(), 409, 'messenger_page_disconnected');
    await q("UPDATE messenger_pages SET status='active', page_token_enc=$2, disconnected_at=NULL WHERE id=$1", [row, encrypt(TOKEN)]);
    await q('DELETE FROM contact_channel_identities WHERE contact_id=$1', [contact]);
    await refusedBefore(await post(), 409, 'recipient_unavailable');
  });

  it('a Page disconnected between the check and the send is a failed intent, not an unclear one', async () => {
    await q("UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL, disconnected_at=now() WHERE id=$1", [row]);
    await expect(dispatchOnceOrUncertain(a.accountId, 'msgr_send:test', () => sendMessengerMessage({ accountId: a.accountId, conversationId: chat, sender: 'staff', content: { text: 'x' } })))
      .rejects.toMatchObject({ code: 'messenger_page_disconnected' });
    expect([(await intents()).map((i) => i.status), calls]).toEqual([['failed'], []]);
  });

  it('is unclear, never failed, when Meta has the message and our database cannot store that', async () => {
    const mid = `m_${page}_taken`;
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'bot','text','x',$3)", [a.accountId, chat, mid]);
    meta = () => json({ message_id: mid });
    const request = { client_request_id: randomUUID() };
    // Another member: the others' 60 a minute are used up by the tests above.
    const again = () => post(request, a.users.admin);
    const answer = await again();
    expect(answer).toMatchObject({ status: 409, error: 'delivery_uncertain', message_id: expect.any(String) });
    const ours = async () => (await answers()).map((m) => [m.id, m.status, m.message_id]);
    expect(await ours()).toEqual([[answer.message_id, 'unknown', null]]);
    expect(await again()).toEqual(answer);
    // The send record has Meta's answer: asked again, also after a stop in the middle, the row is settled from it.
    await q('DELETE FROM messages WHERE conversation_id=$1 AND message_id=$2', [chat, mid]);
    for (const status of ['unknown', 'sending']) {
      await q('UPDATE messages SET status=$2, message_id=NULL WHERE id=$1', [answer.message_id, status]);
      expect(await again()).toMatchObject({ status: 200, message_id: answer.message_id, provider_message_id: mid });
      expect(await ours()).toEqual([[answer.message_id, 'sent', mid]]);
    }
    expect(calls).toHaveLength(1);
  });
});
