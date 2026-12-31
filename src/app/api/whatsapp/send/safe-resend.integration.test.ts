// Safe resend (client_request_id) on a real PostgreSQL, through the real send route, session, membership and CSRF checks,
// with only Meta's HTTP faked: one id never sends twice on WhatsApp, Instagram or website chat, whatever happened to the
// first try; the repeat answer comes from the first outcome; ids of other members and workspaces are independent; and a
// send without the field leaves no row and no intent. Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requestChatDelete, runChatDelete, CHAT_DELETE_JOB } from '@/lib/inbox/chat-delete-job';
import { listNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const storage = vi.hoisted(() => ({ failures: 0, passes: 0 }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  providerMediaUrl: vi.fn(async (_account: string, url: string) => {
    if (storage.failures > 0 && storage.passes-- <= 0) throw new Error('storage down');
    return url;
  }),
}));

const databases = fixtureDatabaseUrls();
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const accepted = async () => {
  const id = `mid.${randomUUID()}`;
  return Response.json({ messages: [{ id }], message_id: id, recipient_id: '1' });
};
const timeout = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));
const refused = async () => Response.json({ error: { message: 'no', code: 131047 } }, { status: 400 });

describe.skipIf(!databases)('POST /api/whatsapp/send with client_request_id, on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let POST: (request: Request) => Promise<Response>;
  let igChat: string, webChat: string, igTemplate: string;
  let original: string, photo: string;
  const q = (sql: string, values: unknown[] = []) => fixtureOwnerPool().query(sql, values);
  const send = async (user: FixtureUser, body: unknown) => {
    const request = await signedRequest(user, 'POST', '/api/whatsapp/send', body);
    setRouteHeader(request.headers, '/api/whatsapp/send'); // As the proxy does: a custom role is read for this address.
    const res = await callRoute(POST, request);
    return { status: res.status, json: await res.json() };
  };
  const text = (over: Record<string, unknown> = {}) => ({ conversation_id: pair.a.conversationId, message_type: 'text',
    content_text: 'Hello', client_request_id: randomUUID(), ...over });
  /** A forward of a stored message: what is sent is read from it. */
  const forward = (id: string, over: Record<string, unknown> = {}) => ({ conversation_id: pair.a.conversationId, forward_message_id: id,
    client_request_id: randomUUID(), ...over }) as unknown as ReturnType<typeof text>;
  const stored = async (requestId: string) => (await q('SELECT * FROM send_requests WHERE client_request_id=$1', [requestId])).rows;
  const messages = async (conversationId: string) =>
    (await q("SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conversationId])).rows[0].n as number;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'resend' });
    const { a } = pair;
    const owner = a.users.owner.userId;
    const contact = async (name: string) => (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
      [a.accountId, owner, `91000${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`, name])).rows[0].id as string;
    const inbound = (conversation: string) => q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status)
      VALUES($1,$2,'customer','text','hi','delivered')`, [a.accountId, conversation]);
    const fan = await contact('Instagram fan'), visitor = await contact('Visitor');
    const ig = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id`,
    [a.accountId, `91${String(Date.now()).slice(-9)}`, encrypt('test-only-ig-token'), owner])).rows[0].id;
    await q('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)',
      [a.accountId, fan, ig, `2${String(Date.now()).slice(-9)}`]);
    igChat = (await q("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id",
      [a.accountId, owner, fan, ig])).rows[0].id;
    const widget = (await q("INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,'Resend',$2,ARRAY['shop.example.com']) RETURNING id",
      [a.accountId, `wk_${randomUUID().replaceAll('-', '').slice(0, 24)}`])).rows[0].id;
    webChat = (await q("INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id) VALUES($1,$2,$3,'webchat',$4) RETURNING id",
      [a.accountId, owner, visitor, widget])).rows[0].id;
    igTemplate = (await q(`INSERT INTO instagram_message_templates(account_id,name,kind,payload) VALUES($1,'Resend',$2,$3) RETURNING id`,
      [a.accountId, 'button', JSON.stringify({ text: 'Pick', buttons: [{ type: 'web_url', title: 'Shop', url: 'https://shop.example.com' }] })])).rows[0].id;
    await inbound(igChat);
    await inbound(webChat);
    const key = `account-${a.accountId}/resend.png`;
    await q(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,'chat-media',$2,'image/png',1)`, [a.accountId, key]);
    const source = async (type: string, content: string, url: string | null) => (await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,status)
      VALUES($1,$2,'customer',$3,$4,$5,'delivered') RETURNING id`, [a.accountId, a.conversationId, type, content, url])).rows[0].id as string;
    original = await source('text', 'Please pass this on', null);
    photo = await source('image', 'The shelf', `/api/media/object?bucket=chat-media&key=${encodeURIComponent(key)}`);
    POST = (await import('./route')).POST;
  });

  beforeEach(async () => {
    storage.failures = storage.passes = 0;
    for (const [key, value] of Object.entries({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123', INSTAGRAM_APP_SECRET: 's',
      INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'v', INBOX_FORWARD_ENABLED: 'true', APP_URL: 'https://crm.tenancy.test', WEBCHAT_ENABLED: 'true' })) vi.stubEnv(key, value);
    vi.stubGlobal('fetch', fetchMock);
    for (const level of ['warn', 'error', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    fetchMock.mockReset().mockImplementation(accepted);
    // The per-member send limit is not what is tested here.
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it.each([
    ['a WhatsApp text', () => text()],
    ['a WhatsApp image', () => text({ message_type: 'image', content_text: undefined, media_url: 'https://cdn.example.invalid/a.jpg' })],
    ['WhatsApp buttons', () => text({ message_type: 'interactive', content_text: undefined,
      interactive_payload: { kind: 'buttons', body: 'Pick', buttons: [{ id: 'y', title: 'Yes' }] } })],
    ['a place', () => text({ message_type: 'location', content_text: undefined, location: { latitude: 12.9, longitude: 77.6 } })],
    ['a template by contact', () => text({ conversation_id: undefined, contact_id: pair.a.contactId, message_type: 'template',
      content_text: undefined, template_name: 'resend_unknown', template_language: 'en_US' })],
    ['a forwarded text', () => forward(original)],
    ['a forwarded photo', () => forward(photo)],
    ['an Instagram text', () => text({ conversation_id: igChat })],
    ['an Instagram image', () => text({ conversation_id: igChat, message_type: 'image', content_text: undefined, media_url: 'https://cdn.example.invalid/a.jpg' })],
    ['a saved Instagram template', () => text({ conversation_id: igChat, message_type: 'ig_template', content_text: undefined, template_id: igTemplate })],
  ])('%s: a repeat gets the first message and sends nothing', async (_name, build) => {
    const body = build();
    const first = await send(pair.a.users.agent, body);
    expect(first).toMatchObject({ status: 200, json: { success: true } });
    expect(first.json).not.toHaveProperty('repeated');
    const repeat = await send(pair.a.users.agent, body);
    expect(repeat).toEqual({ status: 200, json: { ...first.json, repeated: true } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await stored(body.client_request_id as string)).toMatchObject([{ status: 'sent', message_id: first.json.message_id,
      account_id: pair.a.accountId, user_id: pair.a.users.agent.userId, http_status: null, error_code: null }]);
  });

  it('equal website chat requests at the same time store one reply', async () => {
    const body = text({ conversation_id: webChat });
    const before = await messages(webChat);
    const all = await Promise.all(Array.from({ length: 5 }, () => send(pair.a.users.agent, body)));
    expect(all.filter((r) => r.status === 200 && !r.json.repeated)).toHaveLength(1);
    for (const r of all.filter((x) => x.status !== 200)) expect(r).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    expect(await messages(webChat)).toBe(before + 1);
  });

  it('a website chat reply is stored once', async () => {
    const body = text({ conversation_id: webChat });
    const before = await messages(webChat);
    const first = await send(pair.a.users.agent, body);
    expect(first.status).toBe(200);
    expect(await send(pair.a.users.agent, body)).toEqual({ status: 200, json: { ...first.json, repeated: true } });
    expect(await messages(webChat)).toBe(before + 1);
  });

  it.each(['whatsapp', 'instagram'])('%s: requests with one id at the same time send once', async (channel) => {
    const body = text(channel === 'instagram' ? { conversation_id: igChat } : {});
    const chat = body.conversation_id as string;
    const before = await messages(chat);
    fetchMock.mockImplementation(async () => { await new Promise((done) => setTimeout(done, 300)); return accepted(); });
    const all = await Promise.all(Array.from({ length: 5 }, () => send(pair.a.users.agent, body)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(all.filter((r) => r.status === 200 && !r.json.repeated)).toHaveLength(1);
    for (const r of all.filter((x) => x.status !== 200)) expect(r).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    expect(await send(pair.a.users.agent, body)).toMatchObject({ status: 200, json: { repeated: true } });
    expect(await messages(chat)).toBe(before + 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['whatsapp', 'timeout', timeout, 'send_uncertain'],
    ['whatsapp', '500', async () => Response.json({ error: { message: 'oops' } }, { status: 500 }), 'send_uncertain'],
    ['instagram', 'timeout', timeout, 'delivery_uncertain'],
  ] as const)('%s: after an unclear first try (%s) the repeat is send_uncertain and sends nothing', async (channel, _how, answer, code) => {
    fetchMock.mockImplementation(answer);
    const body = text(channel === 'instagram' ? { conversation_id: igChat } : {});
    const first = await send(pair.a.users.agent, body);
    expect(first.status).toBe(409);
    expect(first.json.code ?? first.json.error).toBe(code);
    const calls = fetchMock.mock.calls.length;
    fetchMock.mockImplementation(accepted);
    expect(await send(pair.a.users.agent, body)).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    // An admin finds it, with its chat, under Needs review.
    const review = await listNeedsReview(pair.a.users.owner.context, { pageSize: 50 });
    expect(review.items.some((item) => item.conversation_id === body.conversation_id && !item.can_send_again)).toBe(true);
  });

  // What a process leaves that died during the send: a claimed row, its intent, and no message.
  const crashed = async (body: ReturnType<typeof text>, intent: 'dispatching' | 'accepted' | null, age = '20 minutes') => {
    const first = await send(pair.a.users.agent, body);
    expect(first.status).toBe(200);
    const [row] = await stored(body.client_request_id);
    const key = `${pair.a.accountId}:inbox:${row.conversation_id}:${pair.a.users.agent.userId}:${body.client_request_id}`;
    await q('DELETE FROM messages WHERE id=$1', [first.json.message_id]);
    await q("UPDATE send_requests SET status='claimed', message_id=NULL WHERE client_request_id=$1", [body.client_request_id]);
    const { rows: [old] } = await q('DELETE FROM outbound_intents WHERE idempotency_key=$1 RETURNING result', [key]);
    expect(old.result).toMatchObject({ id: first.json.whatsapp_message_id });
    // Inserted again, not updated: a trigger keeps updated_at at now() on an update.
    if (intent) await q('INSERT INTO outbound_intents(account_id,idempotency_key,status,result,updated_at) VALUES($1,$2,$3,$4,now()-$5::interval)',
      [pair.a.accountId, key, intent, intent === 'accepted' ? JSON.stringify(old.result) : null, age]);
    fetchMock.mockClear();
    return first;
  };
  const inReview = async (conversationId: string) =>
    (await listNeedsReview(pair.a.users.owner.context, { pageSize: 50 })).items.filter((item) => item.conversation_id === conversationId && item.reason === 'stuck_sending').length;

  it('died while sending: the repeat is send_uncertain, sends nothing, and an admin finds it under Needs review', async () => {
    const body = text();
    await crashed(body, 'dispatching');
    const repeat = await send(pair.a.users.agent, body);
    expect(repeat).toMatchObject({ status: 409, json: { code: 'send_uncertain', error: expect.stringContaining('Needs review') } });
    expect(await inReview(pair.a.conversationId)).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    await q("UPDATE outbound_intents SET status='failed' WHERE account_id=$1 AND status='dispatching'", [pair.a.accountId]);
  });

  it('died before the send: the repeat is send_uncertain and does not point to Needs review, where nothing is', async () => {
    const body = text();
    await crashed(body, null);
    const repeat = await send(pair.a.users.agent, body);
    expect(repeat).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    expect(repeat.json.error).not.toContain('Needs review');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a text', () => text({ content_text: 'Only at the customer' }), { content_type: 'text', content_text: 'Only at the customer' }],
    ['a template by contact', () => text({ conversation_id: undefined, contact_id: pair.a.contactId, message_type: 'template',
      content_text: 'Rendered', template_name: 'resend_unknown', template_language: 'en_US' }), { content_type: 'template', content_text: 'Rendered' }],
    ['a forwarded text', () => forward(original), { content_type: 'text', content_text: 'Please pass this on' }],
    ['a forwarded photo', () => forward(photo), { content_type: 'image', content_text: 'The shelf' }],
    ['a contact card', () => {
      vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', 'true');
      return text({ message_type: 'contacts', content_text: undefined, contacts: [{ name: 'Asha Shop', phone: '+919876543210' }] });
    }, { content_type: 'interactive', content_text: 'Asha Shop' }],
  ])('delivered but not saved (%s): the repeat says sent and puts the message in the chat, without sending', async (_name, build, row) => {
    const body = build() as ReturnType<typeof text>;
    const first = await crashed(body, 'accepted');
    // The 24-hour window may have closed since: it does not matter for a message that is already out.
    const repeat = await send(pair.a.users.agent, body);
    expect(repeat).toEqual({ status: 200, json: { success: true, message_id: expect.any(String), whatsapp_message_id: first.json.whatsapp_message_id, repeated: true } });
    expect((await q('SELECT content_type, content_text, status, message_id, sender_id FROM messages WHERE id=$1 AND conversation_id=$2',
      [repeat.json.message_id, pair.a.conversationId])).rows).toEqual([{ ...row, status: 'sent', message_id: first.json.whatsapp_message_id, sender_id: pair.a.users.agent.userId }]);
    // Saved once.
    expect(await send(pair.a.users.agent, body)).toEqual(repeat);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('delivered a moment ago and not saved yet: the repeat says sent and leaves the saving to the first try', async () => {
    const body = text();
    const first = await crashed(body, 'accepted', '1 second');
    const before = await messages(pair.a.conversationId);
    expect(await send(pair.a.users.agent, body)).toEqual({ status: 200,
      json: { success: true, message_id: null, whatsapp_message_id: first.json.whatsapp_message_id, repeated: true } });
    expect(await messages(pair.a.conversationId)).toBe(before);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an Instagram message delivered while its row still says sending: the repeat finishes that row', async () => {
    const body = text({ conversation_id: igChat });
    const first = await send(pair.a.users.agent, body);
    await q("UPDATE messages SET status='sending', message_id=NULL WHERE id=$1", [first.json.message_id]);
    await q("UPDATE send_requests SET status='claimed' WHERE client_request_id=$1", [body.client_request_id]);
    const before = await messages(igChat);
    expect(await send(pair.a.users.agent, body)).toEqual({ status: 200, json: { ...first.json, repeated: true } });
    expect((await q('SELECT status, message_id FROM messages WHERE id=$1', [first.json.message_id])).rows[0])
      .toEqual({ status: 'sent', message_id: first.json.provider_message_id });
    expect(await messages(igChat)).toBe(before);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a send the database could not save answers db_error first and sent on the repeat', async () => {
    const body = text();
    const same = `mid.${randomUUID()}`;
    // The unique provider id is taken, so the insert fails.
    const taken = (await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,status,message_id) VALUES($1,$2,'agent','text','sent',$3) RETURNING id",
      [pair.a.accountId, pair.a.conversationId, same])).rows[0].id;
    fetchMock.mockImplementation(async () => Response.json({ messages: [{ id: same }] }));
    expect(await send(pair.a.users.agent, body)).toMatchObject({ status: 500, json: { code: 'db_error' } });
    expect(await send(pair.a.users.agent, body)).toEqual({ status: 200, json: { success: true, message_id: taken, whatsapp_message_id: same, repeated: true } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('over the send limit or blocked by support: a repeat is answered from its first try, and a new id is not used up', async () => {
    const unclear = text(), sent = text(), fresh = text();
    await send(pair.a.users.agent, sent);
    fetchMock.mockImplementation(timeout);
    expect((await send(pair.a.users.agent, unclear)).status).toBe(409);
    fetchMock.mockReset().mockImplementation(accepted);
    await q("UPDATE auth_rate_limits SET attempts=100000, reset_at=now()+interval '1 hour'");
    expect((await send(pair.a.users.agent, fresh)).status).toBe(429);
    expect(await send(pair.a.users.agent, unclear)).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    expect(await send(pair.a.users.agent, sent)).toMatchObject({ status: 200, json: { repeated: true } });
    await q('DELETE FROM auth_rate_limits');
    await q("INSERT INTO account_lifecycle(account_id,status,block_manual) VALUES($1,'active',true)", [pair.a.accountId]);
    try {
      expect(await send(pair.a.users.agent, fresh)).toMatchObject({ status: 403, json: { code: 'workspace_manual_blocked' } });
      expect(await send(pair.a.users.agent, unclear)).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    } finally {
      await q('DELETE FROM account_lifecycle WHERE account_id=$1', [pair.a.accountId]);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    const now = await send(pair.a.users.agent, fresh);
    expect(now.status).toBe(200);
    expect(now.json).not.toHaveProperty('repeated');
  });

  it.each([
    ['a list with a picture', { kind: 'list', body: 'Pick', button_label: 'Options', sections: [{ rows: [{ id: 'a', title: 'A' }] }],
      media: { type: 'image', url: 'https://cdn.example.invalid/a.jpg' } }],
    ['buttons with a place', { kind: 'buttons', body: 'Pick', buttons: [{ id: 'y', title: 'Yes' }], media: { type: 'location', latitude: 1, longitude: 2 } }],
  ])('%s, refused after its first part was delivered, is unclear and never "nothing was sent"', async (_name, interactive_payload) => {
    fetchMock.mockImplementationOnce(accepted).mockImplementation(refused);
    const body = text({ message_type: 'interactive', content_text: undefined, interactive_payload });
    for (let i = 0; i < 2; i++) expect(await send(pair.a.users.agent, body)).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Refused at the first part: nothing went out, so it is a plain refusal.
    fetchMock.mockReset().mockImplementation(refused);
    const whole = { ...body, client_request_id: randomUUID() };
    for (let i = 0; i < 2; i++) expect(await send(pair.a.users.agent, whole)).toMatchObject({ status: 502, json: { code: 'meta_error', meta_code: 131047 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a marketing template on Meta\'s marketing route sends once', async () => {
    const { a } = pair;
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    await q("UPDATE whatsapp_config SET marketing_api_enabled=true, marketing_api_status='ONBOARDED' WHERE id=$1", [a.whatsappConfigId]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,category,language,body_text,status) VALUES($1,$2,'resend_promo','Marketing','en_US','Our sale is on','APPROVED')`,
      [a.accountId, a.users.owner.userId]);
    const body = text({ message_type: 'template', content_text: undefined, template_name: 'resend_promo', template_language: 'en_US' });
    try {
      const first = await send(a.users.agent, body);
      expect(first.status).toBe(200);
      expect(await send(a.users.agent, body)).toEqual({ status: 200, json: { ...first.json, repeated: true } });
      expect(fetchMock.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual(['marketing_messages']);
    } finally {
      await q('UPDATE whatsapp_config SET marketing_api_enabled=false WHERE id=$1', [a.whatsappConfigId]);
    }
  });

  it('a refused first try gives the same refusal again and calls Meta zero times', async () => {
    fetchMock.mockImplementation(refused);
    const wa = text(), ig = text({ conversation_id: igChat });
    const firstWa = await send(pair.a.users.agent, wa), firstIg = await send(pair.a.users.agent, ig);
    expect(firstWa).toMatchObject({ status: 502, json: { code: 'meta_error', meta_code: 131047 } });
    // meta_code is what tells the phone app that this is certain, so its next try takes a new id.
    expect(firstIg).toMatchObject({ status: 502, json: { error: 'meta_error', meta_code: 131047 } });
    fetchMock.mockReset().mockImplementation(accepted);
    const again = await send(pair.a.users.agent, wa);
    expect(again).toEqual({ status: 502, json: { error: expect.any(String), code: 'meta_error', meta_code: 131047 } });
    expect(await send(pair.a.users.agent, ig)).toEqual({ status: 502,
      json: { error: 'meta_error', code: 'meta_error', meta_code: 131047, message: expect.any(String), message_id: firstIg.json.message_id } });
    expect(fetchMock).not.toHaveBeenCalled();
    // Without an id both answers are as before.
    fetchMock.mockImplementation(refused);
    const plain = await send(pair.a.users.agent, text({ conversation_id: igChat, client_request_id: undefined }));
    expect(plain).toEqual({ status: 502, json: { error: 'meta_error', message: expect.any(String), message_id: expect.any(String) } });
  });

  it.each([
    ['whatsapp', 'Meta gives no code', async () => Response.json({ error: { message: 'no' } }, { status: 400 }), 1],
    ['instagram', 'Meta gives no code', async () => Response.json({ error: { message: 'no' } }, { status: 400 }), 1],
    ['whatsapp', 'staging does not allow the recipient', null, 0],
    ['instagram', 'staging does not allow the recipient', null, 0],
  ] as const)('%s: %s: a clear refusal (422), first and repeated, and never listed as unclear', async (channel, _why, answer, calls) => {
    if (answer) fetchMock.mockImplementation(answer);
    else for (const [key, value] of Object.entries({ APP_ENV: 'staging', STAGING_ALLOWED_RECIPIENTS: '+15550000000' })) vi.stubEnv(key, value);
    const body = text(channel === 'instagram' ? { conversation_id: igChat } : {});
    const open = async () => (await q("SELECT count(*)::int AS n FROM outbound_intents WHERE account_id=$1 AND status IN ('unknown','dispatching')", [pair.a.accountId])).rows[0].n;
    const before = await open();
    for (let i = 0; i < 2; i++) {
      const got = await send(pair.a.users.agent, body);
      expect(got).toMatchObject({ status: 422 });
      expect(got.json.code ?? got.json.error).toBe('meta_error');
      expect(got.json).not.toHaveProperty('meta_code');
    }
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(await stored(body.client_request_id)).toMatchObject([{ status: 'refused', http_status: 422, error_code: 'meta_error', meta_code: null }]);
    expect(await open()).toBe(before);
    // The person tries again with a new id once the cause is gone.
    vi.stubEnv('APP_ENV', undefined);
    fetchMock.mockImplementation(accepted);
    expect(await send(pair.a.users.agent, { ...body, client_request_id: randomUUID() })).toMatchObject({ status: 200, json: { success: true } });
  });

  it('website chat: a refusal is a 4xx with its code, first and repeated', async () => {
    const body = text({ conversation_id: webChat, message_type: 'location', content_text: undefined, location: { latitude: 1, longitude: 2 } });
    const first = await send(pair.a.users.agent, body);
    expect(first).toMatchObject({ status: 409, json: { error: 'channel_not_supported' } });
    expect(await send(pair.a.users.agent, body)).toMatchObject({ status: 409, json: { error: 'channel_not_supported', code: 'channel_not_supported' } });
  });

  it('a refusal before Meta (closed window, unknown chat) is repeated too', async () => {
    const closed = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Quiet') RETURNING id",
      [pair.a.accountId, pair.a.users.owner.userId, `91000${String(Date.now()).slice(-7)}`])).rows[0].id;
    const chat = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
      [pair.a.accountId, pair.a.users.owner.userId, closed, pair.a.whatsappConfigId])).rows[0].id;
    const late = text({ conversation_id: chat });
    for (let i = 0; i < 2; i++) expect(await send(pair.a.users.agent, late)).toMatchObject({ status: 409, json: { code: 'window_closed' } });
    const other = text({ conversation_id: pair.b.conversationId });
    expect((await send(pair.a.users.agent, other)).status).toBe(404);
    // The first answer has only a text; a repeat always has a code.
    expect(await send(pair.a.users.agent, other)).toMatchObject({ status: 404, json: { code: 'send_refused' } });
    expect((await stored(other.client_request_id))[0].conversation_id).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a repeated refusal in an Instagram or website chat always has the code of the first one', async () => {
    const empty = text({ conversation_id: igChat, content_text: '' });
    expect(await send(pair.a.users.agent, empty)).toMatchObject({ status: 400, json: { code: 'bad_request' } });
    expect(await send(pair.a.users.agent, empty)).toMatchObject({ status: 400, json: { error: 'bad_request', code: 'bad_request' } });
    vi.stubEnv('WEBCHAT_ENABLED', undefined);
    const off = text({ conversation_id: webChat });
    for (let i = 0; i < 2; i++) expect(await send(pair.a.users.agent, off)).toMatchObject({ status: 409, json: { code: 'channel_not_supported' } });
    const wrongChat = text({ message_type: 'ig_template', content_text: undefined, template_id: igTemplate });
    expect(await send(pair.a.users.agent, wrongChat)).toMatchObject({ status: 409, json: { error: 'channel_not_supported' } });
    expect(await send(pair.a.users.agent, wrongChat)).toMatchObject({ status: 409, json: { code: 'channel_not_supported' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a picture', () => text({ message_type: 'image', content_text: undefined, media_url: 'https://cdn.example.invalid/a.jpg' }), 502],
    ['an Instagram picture', () => text({ conversation_id: igChat, message_type: 'image', content_text: undefined, media_url: 'https://cdn.example.invalid/a.jpg' }), 500],
  ])('storage down (%s): nothing was sent and nothing is recorded, so the same id sends once storage is back', async (_name, build, status) => {
    storage.failures = Infinity;
    const body = build();
    expect((await send(pair.a.users.agent, body)).status).toBe(status);
    expect(await stored(body.client_request_id)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    storage.failures = 0;
    const second = await send(pair.a.users.agent, body);
    expect(second.status).toBe(200);
    expect(second.json).not.toHaveProperty('repeated');
    expect(await send(pair.a.users.agent, body)).toEqual({ status: 200, json: { ...second.json, repeated: true } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('storage down while signing the picture of an interactive message: no intent, so nothing false under Needs review', async () => {
    const body = text({ message_type: 'interactive', content_text: undefined, interactive_payload: { kind: 'buttons', body: 'Pick',
      buttons: [{ id: 'y', title: 'Yes' }], media: { type: 'image', url: 'https://cdn.example.invalid/a.jpg' } } });
    // The first call checks access, the second signs the link.
    storage.passes = 1;
    storage.failures = Infinity;
    const intents = async () => (await q('SELECT count(*)::int AS n FROM outbound_intents WHERE account_id=$1', [pair.a.accountId])).rows[0].n;
    const before = await intents();
    expect(await send(pair.a.users.agent, body)).toMatchObject({ status: 502, json: { code: 'meta_error' } });
    expect(await intents()).toBe(before);
    storage.failures = 0;
    expect((await send(pair.a.users.agent, body)).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['clear', 'delete'] as const)('a chat an admin asked to %s since: every id still gets its first outcome, and nothing is sent or put back', async (action) => {
    const { accountId, users: { agent, admin, owner } } = pair.a;
    const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Leaving') RETURNING id",
      [accountId, owner.userId, `91000${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`])).rows[0].id;
    const chat = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
      [accountId, owner.userId, contact, pair.a.whatsappConfigId])).rows[0].id;
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'customer','text','hi','delivered')", [accountId, chat]);
    const sent = text({ conversation_id: chat }), unclear = text({ conversation_id: chat }), no = text({ conversation_id: chat });
    const first = await send(agent, sent);
    expect(first.status).toBe(200);
    fetchMock.mockImplementation(timeout);
    expect((await send(agent, unclear)).status).toBe(409);
    fetchMock.mockImplementation(refused);
    expect((await send(agent, no)).status).toBe(502);
    await requestChatDelete({ ...admin.context, userId: admin.userId }, chat, action);
    const { rows: [job] } = await q("SELECT id, payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'conversationId'=$3", [accountId, CHAT_DELETE_JOB, chat]);
    expect(await runChatDelete(accountId, job.payload, job.id)).toBe(action === 'clear' ? 'cleared' : 'deleted');
    fetchMock.mockReset().mockImplementation(accepted);
    expect(await send(agent, sent)).toMatchObject({ status: 200, json: { success: true, message_id: first.json.message_id, repeated: true } });
    expect(await send(agent, unclear)).toMatchObject({ status: 409, json: { code: 'send_uncertain' } });
    expect(await send(agent, no)).toMatchObject({ status: 502, json: { code: 'meta_error', meta_code: 131047 } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await q('SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1', [chat])).rows[0].n).toBe(0);
    // An admin still finds the unclear one with its customer.
    const { items } = await listNeedsReview(owner.context, { pageSize: 50 });
    expect(items.filter((item) => item.contact?.id === contact)).toHaveLength(1);
  });

  it('another body with a used id is request_id_reused; the same body in another field order is the same request', async () => {
    const body = text();
    await send(pair.a.users.agent, body);
    expect(await send(pair.a.users.agent, { ...body, content_text: 'Changed' })).toMatchObject({ status: 409, json: { code: 'request_id_reused' } });
    const reordered = Object.fromEntries(Object.entries({ ...body, client_request_id: body.client_request_id.toUpperCase() }).reverse());
    expect(await send(pair.a.users.agent, reordered)).toMatchObject({ status: 200, json: { repeated: true } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The row keeps a hash, never the text.
    expect(JSON.stringify(await stored(body.client_request_id))).not.toContain('Hello');
  });

  it('a forward: its id covers the message and the chat, is claimed once and holds a refusal; without an id every forward is sent', async () => {
    const { agent } = pair.a.users, chat = pair.a.conversationId;
    fetchMock.mockImplementation(async () => { await new Promise((done) => setTimeout(done, 300)); return accepted(); });
    // A forward drops every other field, so this is no form and keeps its id.
    const body = forward(original, { message_type: 'form' });
    const all = await Promise.all(Array.from({ length: 3 }, () => send(agent, body)));
    expect(all.filter((r) => r.status === 200 && !r.json.repeated)).toHaveLength(1);
    fetchMock.mockImplementation(accepted);
    const { client_request_id } = body;
    for (const other of [forward(photo, { client_request_id, message_type: 'form' }), forward(original, { client_request_id, message_type: 'form', conversation_id: igChat }),
      text({ client_request_id, content_text: 'Please pass this on' })])
      expect(await send(agent, other)).toMatchObject({ status: 409, json: { code: 'request_id_reused' } });
    // The message may be hidden from the team since: the repeat only tells what happened.
    await q('UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE id=$1', [original, pair.a.users.admin.userId]);
    try {
      expect(await send(agent, body)).toMatchObject({ status: 200, json: { success: true, repeated: true } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const refusal = forward(original);
      const first = await send(agent, refusal);
      expect([404, 409]).toContain(first.status);
      expect(await send(agent, refusal)).toMatchObject({ status: first.status, json: { code: first.json.code } });
    } finally {
      await q('UPDATE messages SET hidden_at=NULL, hidden_by=NULL WHERE id=$1', [original]);
    }
    const wrongChat = forward(original, { conversation_id: igChat });
    for (let i = 0; i < 2; i++) expect(await send(agent, wrongChat)).toMatchObject({ status: 409, json: { code: 'forward_target_unsupported' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const before = await messages(chat);
    const plain = forward(original, { client_request_id: undefined });
    for (let i = 0; i < 2; i++) expect(Object.keys((await send(agent, plain)).json)).toEqual(['success', 'message_id', 'whatsapp_message_id']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await messages(chat)).toBe(before + 2);
  });

  it('[TEN-01] the same id from another member or another workspace is its own request', async () => {
    const body = text();
    const first = await send(pair.a.users.agent, body);
    const colleague = await send(pair.a.users.admin, body);
    expect(colleague.status).toBe(200);
    expect(colleague.json).not.toHaveProperty('repeated');
    expect(colleague.json.message_id).not.toBe(first.json.message_id);
    const elsewhere = await send(pair.b.users.agent, { ...body, conversation_id: pair.b.conversationId });
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.json).not.toHaveProperty('repeated');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await stored(body.client_request_id)).toHaveLength(3);
  });

  it('[TEN-01] a viewer claims nothing, and the app role cannot read the table', async () => {
    const body = text();
    expect((await send(pair.a.users.viewer, body)).status).toBe(403);
    expect(await stored(body.client_request_id)).toEqual([]);
    await expect(withTenant(pair.a.context, (tx) => tx.$queryRaw`SELECT 1 FROM send_requests`, getPrisma())).rejects.toThrow(/permission denied/i);
  });

  it('judges a custom role by its level in chats, for a new id and for a repeat', async () => {
    const { accountId, users: { agent } } = pair.a;
    const { clearSessionCacheForTests } = await import('@/lib/auth/session-cache');
    const id = (await q("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Resend test','admin') RETURNING id", [accountId])).rows[0].id as string;
    const access = async (levels: Record<string, string>) => {
      await q('UPDATE account_roles SET access=$2 WHERE id=$1', [id, levels]);
      clearSessionCacheForTests();
    };
    await q('UPDATE account_memberships SET custom_role_id=$3 WHERE account_id=$1 AND user_id=$2', [accountId, agent.userId, id]);
    try {
      const body = text();
      await access({ chats: 'agent', channels: 'none' });
      const first = await send(agent, body);
      expect(first).toMatchObject({ status: 200, json: { success: true } });
      expect(await send(agent, body)).toEqual({ status: 200, json: { ...first.json, repeated: true } });
      for (const level of ['viewer', 'none']) {
        await access({ chats: level, channels: 'admin' });
        const fresh = text();
        expect((await send(agent, body)).status, level).toBe(403);
        expect((await send(agent, fresh)).status, level).toBe(403);
        expect(await stored(fresh.client_request_id)).toEqual([]);
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await q('UPDATE account_memberships SET custom_role_id=NULL WHERE account_id=$1 AND user_id=$2', [accountId, agent.userId]);
      await q('DELETE FROM account_roles WHERE id=$1', [id]);
      clearSessionCacheForTests();
    }
  });

  it('refuses an id that is not a UUID, before anything is sent', async () => {
    for (const id of ['abc', '', 7]) expect(await send(pair.a.users.agent, text({ client_request_id: id }))).toMatchObject({ status: 400, json: { code: 'bad_request' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('without the field: two equal sends are two messages, with no request row and no inbox intent', async () => {
    const counts = async () => (await q(`SELECT (SELECT count(*)::int FROM send_requests WHERE account_id=$1) AS requests,
      (SELECT count(*)::int FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2) AS intents`,
    [pair.a.accountId, `${pair.a.accountId}:inbox:%`])).rows[0];
    const before = await counts();
    const body = text({ client_request_id: undefined });
    const answers = [await send(pair.a.users.agent, body), await send(pair.a.users.agent, body)];
    for (const { status, json } of answers) {
      expect(status).toBe(200);
      expect(Object.keys(json)).toEqual(['success', 'message_id', 'whatsapp_message_id']);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockImplementation(timeout);
    // An unclear answer keeps its old shape: 502 meta_error without meta_code.
    const unclear = await send(pair.a.users.agent, body);
    expect(unclear.status).toBe(502);
    expect(Object.keys(unclear.json)).toEqual(['error', 'code']);
    expect(await counts()).toEqual(before);
  });

  it('the retention sweep removes ids after 31 days, once their finished intent is gone', async () => {
    const old = text(), fresh = text();
    await send(pair.a.users.agent, old);
    await send(pair.a.users.agent, fresh);
    await q("UPDATE send_requests SET created_at=now()-interval '30 days' WHERE client_request_id=$1", [fresh.client_request_id]);
    await q("UPDATE send_requests SET created_at=now()-interval '32 days' WHERE client_request_id=$1", [old.client_request_id]);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { DATA_RETENTION, runDataRetentionSweep } = await import('@/lib/jobs/data-retention');
    expect((await runDataRetentionSweep()).sendRequests).toBeGreaterThanOrEqual(1);
    expect(await stored(old.client_request_id)).toEqual([]);
    expect(await stored(fresh.client_request_id)).toHaveLength(1);
    expect(DATA_RETENTION.sendRequestDays).toBeGreaterThan(DATA_RETENTION.outboundIntentDays);
    // An intent that is still there (its outcome was settled late): the same id does not reach Meta or the chat twice.
    fetchMock.mockClear();
    const before = await messages(pair.a.conversationId);
    expect((await send(pair.a.users.agent, old)).status).toBe(500);
    expect(await send(pair.a.users.agent, old)).toMatchObject({ status: 200, json: { repeated: true } });
    expect(await messages(pair.a.conversationId)).toBe(before);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
