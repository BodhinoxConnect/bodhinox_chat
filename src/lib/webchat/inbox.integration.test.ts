// V1.2 website chat, wave 3, on PostgreSQL: the team side. A composer reply is stored 'sent' in one
// transaction (refused for an off widget, another workspace and a foreign quote), the visitor's poll
// marks it delivered and hands out a signed file link, a visitor upload is stored once (idempotent,
// refused while uploads are off), per-member access hides web chats from a limited member until
// ticked (list, counts, visit facts and member_channel_allows alike) and the uploads setting saves.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ real: false, s3Puts: 0, puts: [] as string[], removes: [] as string[],
  record: undefined as undefined | ((accountId: string, bucket: string, key: string, type: string, size: number) => Promise<void>) }));
// With storage.real the real putMedia runs (plan check and bytes in the database); only S3 is a stub.
vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-s3')>()),
  S3Client: class { async send() { storage.s3Puts += 1; return {}; } },
}));
vi.mock('@/lib/storage/server', async (original) => {
  const actual = await original<typeof import('@/lib/storage/server')>();
  return {
  ...actual,
  putMedia: async (...args: Parameters<typeof actual.putMedia>) => {
    if (storage.real) return actual.putMedia(...args);
    const [ctx, bucket, key, body, type] = args;
    storage.puts.push(key);
    await storage.record?.(ctx.accountId, bucket, key, type, body.byteLength);
  },
  removeMedia: async (_ctx: unknown, _bucket: string, key: string) => { storage.removes.push(key); },
  getMedia: async () => ({ contentType: 'image/png', object: { Body: { transformToWebStream: () => new Blob(['png']).stream() } } }),
  };
});

import { GET as mediaRoute } from '@/app/api/public/webchat/[key]/media/[messageId]/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { channelAccessFor, listMemberChannels, setMemberChannels } from '@/lib/inbox/channel-access';
import { countInboxConversations, listInboxConversations } from '@/lib/inbox/conversation-list';
import { parseListQuery } from '@/lib/inbox/inbox-filters';
import { mediaObjectUrl } from '@/lib/storage/client';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { sendWebchatFromComposer, WebchatSendError } from './composer-send';
import { ingestWebchatMessage, listVisitorMessages, markVisitorRead, openSession, WebchatPublicError } from './ingest';
import { signWebchatMedia, webchatMediaExpiry } from './media-url';
import { parsePageUrl } from './page-url';
import { ingestWebchatUpload } from './uploads';
import { getConversationVisit } from './visit';
import { visitorTokenHash } from './visitor-token';
import { updateWidget } from './widgets';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const ORIGIN = 'https://app.webchat-w3.test';
const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let a: TenantFixture, b: TenantFixture;
interface Widget { accountId: string; widgetId: string }
let wA: Widget;
let token = '';
let publicKey = '';
let conversation = '';

const page = parsePageUrl('https://shop.example.com/pricing?utm_source=newsletter&utm_campaign=spring')!;
const refusal = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) =>
  e instanceof WebchatSendError ? e.code : e instanceof WebchatPublicError ? e.code : `error:${String(e)}`);
const reply = (over: Record<string, unknown> = {}) => sendWebchatFromComposer({ accountId: a.accountId, userId: a.users.owner.userId,
  conversationId: conversation, messageType: 'text', contentText: 'Hi from the team', ...over }, ORIGIN);
const ids = async (ctx: TenantFixture['context'], query = parseListQuery(new URLSearchParams(), { webchat: true })) =>
  (await listInboxConversations(ctx, query)).conversations.map((row) => row.id);

describe.skipIf(!databases)('website chat in the team inbox on PostgreSQL (v1.2-w3)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    process.env.WEBCHAT_ENABLED = 'true';
    process.env.APP_URL = ORIGIN;
    process.env.ENCRYPTION_KEY ||= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'webchat-w3' }));
    for (const t of [a, b]) {
      await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
        VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat w3 test', 'ops@bodhinox.test')
        ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
    }
    publicKey = `wk_${randomBytes(18).toString('base64url')}`;
    const [row] = await q<{ id: string }>(`INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings)
      VALUES($1,'W3',$2,$3,'{"visitor_uploads":true}'::jsonb) RETURNING id`, [a.accountId, publicKey, ['shop.example.com']]);
    wA = { accountId: a.accountId, widgetId: row.id };
    const opened = await openSession({ ...wA, tokenHash: null, page, referrerHost: 'google.com' });
    token = visitorTokenHash(opened.visitorToken!);
    const first = await ingestWebchatMessage({ ...wA, tokenHash: token, clientMessageId: randomUUID(), text: 'Hello?' });
    conversation = (await q<{ conversation_id: string }>('SELECT conversation_id FROM messages WHERE id=$1', [first.messageId]))[0].conversation_id;
    storage.record = async (accountId, bucket, key, type, size) => {
      await q(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT (account_id,bucket,object_key) DO NOTHING`, [accountId, bucket, key, type, size]);
    };
  });

  afterAll(async () => {
    delete process.env.WEBCHAT_ENABLED;
    if (databases) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a?.accountId, b?.accountId].filter(Boolean)]).catch(() => undefined);
      await cleanupTenants([a?.accountId, b?.accountId].filter(Boolean) as string[]);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('stores a team reply as sent, moves the preview, and the poll marks it delivered', async () => {
    const { messageId } = await reply();
    const [stored] = await q<{ status: string; sender_type: string; content_text: string }>(
      'SELECT status, sender_type, content_text FROM messages WHERE id=$1', [messageId]);
    expect(stored).toEqual({ status: 'sent', sender_type: 'agent', content_text: 'Hi from the team' });
    expect((await q<{ last_message_text: string }>('SELECT last_message_text FROM conversations WHERE id=$1', [conversation]))[0].last_message_text)
      .toBe('Hi from the team');
    // No outbound intent: nothing goes to a provider.
    expect(await q('SELECT 1 FROM outbound_intents WHERE account_id=$1 AND conversation_id=$2', [a.accountId, conversation])).toHaveLength(0);
    const listed = await listVisitorMessages({ ...wA, tokenHash: token, after: null, key: KEY });
    expect(listed.find((m) => m.id === messageId)).toMatchObject({ from: 'team', text: 'Hi from the team' });
    expect((await q<{ status: string }>('SELECT status FROM messages WHERE id=$1', [messageId]))[0].status).toBe('delivered');
    // The tick reaches an open thread: the row update is published to the live-update outbox.
    const ticked = async (status: string) => (await q(`SELECT 1 FROM outbox_events WHERE account_id=$1 AND event_type='messages.UPDATE'
      AND payload->'new'->>'id'=$2 AND payload->'new'->>'status'=$3`, [a.accountId, messageId, status])).length;
    expect(await ticked('delivered')).toBeGreaterThan(0);
    // Read, and a later poll never takes it back to delivered.
    await markVisitorRead({ ...wA, tokenHash: token });
    expect(await ticked('read')).toBeGreaterThan(0);
    await listVisitorMessages({ ...wA, tokenHash: token, after: null, key: KEY });
    const [ticks] = await q<{ status: string; delivered: boolean }>('SELECT status, delivered_at IS NOT NULL AS delivered FROM messages WHERE id=$1', [messageId]);
    expect(ticks).toEqual({ status: 'read', delivered: true });
  });

  it('refuses a reply for an off or deleted widget, another workspace and a quote from another chat', async () => {
    await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [wA.widgetId]);
    expect(await refusal(reply())).toBe('widget_off');
    await q('UPDATE web_widgets SET enabled=true WHERE id=$1', [wA.widgetId]);
    expect(await refusal(sendWebchatFromComposer({ accountId: b.accountId, userId: b.users.owner.userId, conversationId: conversation,
      messageType: 'text', contentText: 'x' }, ORIGIN))).toBe('not_found');
    // The fixture's WhatsApp conversation is not a web chat.
    expect(await refusal(reply({ conversationId: a.conversationId }))).toBe('not_found');
    expect(await refusal(reply({ replyToMessageId: a.messageId }))).toBe('invalid_request');
    expect(await refusal(reply({ messageType: 'template' }))).toBe('channel_not_supported');
  });

  it('sends an uploaded photo and the visitor gets a signed link to it', async () => {
    const key = `account-${a.accountId}/chat/${randomUUID()}.png`;
    await storage.record!(a.accountId, 'chat-media', key, 'image/png', 1234);
    const { messageId } = await reply({ messageType: 'image', mediaUrl: mediaObjectUrl('chat-media', key), contentText: 'Our menu' });
    const listed = (await listVisitorMessages({ ...wA, tokenHash: token, after: null, key: KEY })).find((m) => m.id === messageId)!;
    expect(listed.text).toBe('Our menu');
    expect(listed.file).toMatchObject({ mime: 'image/png', name: 'image.png' });
    expect(listed.file!.url).toMatch(new RegExp(`^${ORIGIN}/api/public/webchat/${KEY}/media/${messageId}\\?e=\\d+&s=[A-Za-z0-9_-]{22}$`));
    // A file of another workspace is refused.
    expect(await refusal(reply({ messageType: 'image',
      mediaUrl: mediaObjectUrl('chat-media', `account-${b.accountId}/chat/x.png`) }))).toBe('unsupported_media');
  });

  it('streams a file only for its own signed link, message and widget', async () => {
    const key = `account-${a.accountId}/chat/${randomUUID()}.png`;
    await storage.record!(a.accountId, 'chat-media', key, 'image/png', 1234);
    const mediaUrl = mediaObjectUrl('chat-media', key);
    const { messageId } = await reply({ messageType: 'image', mediaUrl });
    const open = (id: string, signedFor = id, k = publicKey, now = Date.now()) => {
      const e = webchatMediaExpiry(now);
      return mediaRoute(new Request(`${ORIGIN}/api/public/webchat/${k}/media/${id}?e=${e}&s=${signWebchatMedia(wA.widgetId, signedFor, e)}`),
        { params: Promise.resolve({ key: k, messageId: id }) });
    };
    const ok = await open(messageId);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await ok.text()).toBe('png');
    // Another message's signature, and an expired link.
    const { messageId: other } = await reply({ messageType: 'image', mediaUrl });
    expect((await open(messageId, other)).status).toBe(404);
    expect((await open(messageId, messageId, publicKey, Date.now() - 3_600_000)).status).toBe(404);
    // A genuine signature never opens a text row, a WhatsApp message or a reply that did not go out.
    const { messageId: text } = await reply();
    expect((await open(text)).status).toBe(404);
    expect((await open(a.messageId)).status).toBe(404);
    await q("UPDATE messages SET status='failed' WHERE id=$1", [other]);
    expect((await open(other)).status).toBe(404);
    process.env.WEBCHAT_ENABLED = 'false';
    try { expect((await open(messageId)).status).toBe(404); } finally { process.env.WEBCHAT_ENABLED = 'true'; }
  });

  it("[left-e] streams a flow's own picture from flow-media only on a bot row, in this workspace, while flows are on", async () => {
    const own = `account-${a.accountId}/${randomUUID()}.png`;
    await storage.record!(a.accountId, 'flow-media', own, 'image/png', 1234);
    const [{ conversation_id: chat }] = await q<{ conversation_id: string }>("SELECT conversation_id FROM messages WHERE id=$1", [(await reply()).messageId]);
    const row = async (sender: string, key: string) => (await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url,media_type,status)
      VALUES($1,$2,$3,'image',$4,'image/png','sent') RETURNING id`, [a.accountId, chat, sender, mediaObjectUrl('flow-media', key)]))[0].id;
    const open = async (id: string) => {
      const e = webchatMediaExpiry(Date.now());
      return (await mediaRoute(new Request(`${ORIGIN}/api/public/webchat/${publicKey}/media/${id}?e=${e}&s=${signWebchatMedia(wA.widgetId, id, e)}`),
        { params: Promise.resolve({ key: publicKey, messageId: id }) })).status;
    };
    const shown = async (id: string) => (await listVisitorMessages({ ...wA, tokenHash: token, after: null, key: KEY })).some((m) => m.id === id);
    const [bot, agent, customer, foreign] = [await row('bot', own), await row('agent', own), await row('customer', own), await row('bot', `account-${b.accountId}/x.png`)];
    try {
      expect([await open(bot), await shown(bot)]).toEqual([404, false]);
      process.env.WEBCHAT_FLOWS_ENABLED = 'true';
      expect([await open(bot), await shown(bot)]).toEqual([200, true]);
      for (const id of [agent, customer, foreign]) expect(await open(id)).toBe(404);
    } finally {
      delete process.env.WEBCHAT_FLOWS_ENABLED;
      await q('DELETE FROM messages WHERE id = ANY($1::uuid[])', [[bot, agent, customer, foreign]]);
    }
  });

  it('removes the stored file again when the message cannot be stored, and queues the job when it can', async () => {
    const record = storage.record!;
    const upload = () => ingestWebchatUpload({ ...wA, tokenHash: token, clientMessageId: randomUUID(), bytes: PNG, mime: 'image/png', rawName: null });
    // The widget is switched off between the upload and the message transaction.
    storage.record = async (...args) => { await record(...args); await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [wA.widgetId]); };
    try {
      expect(await refusal(upload())).toBe('not_found');
      expect(storage.removes).toEqual([storage.puts.at(-1)]);
    } finally {
      storage.record = record;
      await q('UPDATE web_widgets SET enabled=true WHERE id=$1', [wA.widgetId]);
    }
    const jobs = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='inbound.actions'", [a.accountId]))[0].n;
    const before = await jobs();
    await upload();
    expect(await jobs()).toBe(before + 1);
  });

  it('stores a visitor upload once; a repeat is a duplicate; uploads off stores nothing', async () => {
    const clientMessageId = randomUUID();
    const first = await ingestWebchatUpload({ ...wA, tokenHash: token, clientMessageId, bytes: PNG, mime: 'image/png', rawName: 'me.png' });
    expect(first.duplicate).toBe(false);
    const [row] = await q<{ content_type: string; media_type: string; media_url: string; sender_type: string }>(
      'SELECT content_type, media_type, media_url, sender_type FROM messages WHERE id=$1', [first.messageId]);
    expect(row).toMatchObject({ content_type: 'image', media_type: 'image/png', sender_type: 'customer' });
    expect(row.media_url).toContain(encodeURIComponent(`account-${a.accountId}/webchat/`));
    const again = await ingestWebchatUpload({ ...wA, tokenHash: token, clientMessageId, bytes: PNG, mime: 'image/png', rawName: 'me.png' });
    expect(again).toMatchObject({ messageId: first.messageId, duplicate: true });

    await q(`UPDATE web_widgets SET settings=jsonb_set(settings,'{visitor_uploads}','false') WHERE id=$1`, [wA.widgetId]);
    const puts = storage.puts.length;
    expect(await refusal(ingestWebchatUpload({ ...wA, tokenHash: token, clientMessageId: randomUUID(), bytes: PNG, mime: 'image/png', rawName: null })))
      .toBe('uploads_off');
    expect(storage.puts.length).toBe(puts);
    expect(await refusal(ingestWebchatUpload({ ...wA, tokenHash: 'f'.repeat(64), clientMessageId: randomUUID(), bytes: PNG, mime: 'image/png', rawName: null })))
      .toBe('uploads_off');
    await q(`UPDATE web_widgets SET settings=jsonb_set(settings,'{visitor_uploads}','true') WHERE id=$1`, [wA.widgetId]);
    expect(await refusal(ingestWebchatUpload({ ...wA, tokenHash: 'f'.repeat(64), clientMessageId: randomUUID(), bytes: PNG, mime: 'image/png', rawName: null })))
      .toBe('unauthorized');
  });

  it('refuses a visitor upload when the plan storage is full: no object, no bytes, no message', async () => {
    for (const name of ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'test');
    const limit = (bytes: number) => q('UPDATE account_entitlement_overrides SET limits=$2::jsonb WHERE account_id=$1', [a.accountId, JSON.stringify({ storage_bytes: bytes })]);
    const state = async () => (await q(`SELECT (SELECT count(*)::int FROM messages WHERE account_id=$1) AS messages,
      (SELECT COALESCE(sum(byte_size),0)::int FROM media_objects WHERE account_id=$1 AND deleted_at IS NULL) AS bytes`, [a.accountId]))[0] as { messages: number; bytes: number };
    const upload = () => refusal(ingestWebchatUpload({ ...wA, tokenHash: token, clientMessageId: randomUUID(), bytes: PNG, mime: 'image/png', rawName: null }));
    storage.real = true;
    storage.s3Puts = 0;
    try {
      const before = await state();
      await limit(before.bytes + PNG.length - 1);
      expect(await upload()).toBe('uploads_off');
      expect(storage.s3Puts).toBe(0);
      expect(await state()).toEqual(before);
      // Room for exactly one more file.
      await limit(before.bytes + PNG.length);
      expect(await upload()).toBe('ok');
      expect(storage.s3Puts).toBe(1);
      expect(await upload()).toBe('uploads_off');
      expect(await state()).toEqual({ messages: before.messages + 1, bytes: before.bytes + PNG.length });
    } finally {
      storage.real = false;
      vi.unstubAllEnvs();
      await q("UPDATE account_entitlement_overrides SET limits='{}'::jsonb WHERE account_id=$1", [a.accountId]);
    }
  });

  it('hides web chats from a limited member until website chat is ticked; owners always see them', async () => {
    const owner = { ...a.context, userId: a.users.owner.userId };
    const agent = a.users.agent.context;
    expect(await ids(a.context)).toContain(conversation);
    expect(await ids(agent)).toContain(conversation);

    await setMemberChannels(owner, a.users.agent.userId, { mode: 'selected', whatsapp: [a.whatsappConfigId], instagram: [] });
    expect(await ids(agent)).not.toContain(conversation);
    expect((await channelAccessFor(agent))).toMatchObject({ restricted: true, webchat: false });
    expect(await withTenant(agent, (tx) => getConversationVisit(tx, a.accountId, conversation))).toBeNull();
    const counts = await countInboxConversations(agent, parseListQuery(new URLSearchParams(), { webchat: true }));
    expect(counts.channels?.webchat ?? 0).toBe(0);

    await setMemberChannels(owner, a.users.agent.userId, { mode: 'selected', whatsapp: [a.whatsappConfigId], instagram: [], webchat: true });
    expect(await ids(agent)).toContain(conversation);
    expect(await ids(agent, parseListQuery(new URLSearchParams({ channel: 'webchat' }), { webchat: true }))).toEqual([conversation]);
    const members = await withTenant(a.context, (tx) => listMemberChannels(tx, a.accountId));
    expect(members.get(a.users.agent.userId)).toMatchObject({ whatsapp: [a.whatsappConfigId], webchat: true });

    // A body without the key (an older tab, a caller that only edits numbers) keeps the tick.
    expect(await setMemberChannels(owner, a.users.agent.userId, { mode: 'selected', whatsapp: [a.whatsappConfigId], instagram: [] }))
      .toEqual({ whatsapp: [a.whatsappConfigId], instagram: [], webchat: true });
    expect(await ids(agent)).toContain(conversation);

    // A channel inbox never lists a web chat.
    expect(await ids(agent, parseListQuery(new URLSearchParams({ scope: 'whatsapp' }), { webchat: true }))).not.toContain(conversation);

    // The database function gives the same answer.
    const allows = async (user: string, role: string) => (await q<{ ok: boolean }>(
      "SELECT member_channel_allows($1,$2,$3,'webchat',NULL,NULL) AS ok", [a.accountId, user, role]))[0].ok;
    expect(await allows(a.users.agent.userId, 'agent')).toBe(true);
    await setMemberChannels(owner, a.users.agent.userId, { mode: 'selected', whatsapp: [a.whatsappConfigId], instagram: [], webchat: false });
    expect(await allows(a.users.agent.userId, 'agent')).toBe(false);
    expect(await allows(a.users.agent.userId, 'admin')).toBe(true);
    // A WhatsApp grant still opens its own number's chats.
    expect((await q<{ ok: boolean }>("SELECT member_channel_allows($1,$2,'agent','whatsapp',$3,NULL) AS ok",
      [a.accountId, a.users.agent.userId, a.whatsappConfigId]))[0].ok).toBe(true);

    // Switch off: the stored tick is neither read nor written by the API helpers.
    const off = await withTenant(a.context, (tx) => listMemberChannels(tx, a.accountId, {}));
    expect(off.get(a.users.agent.userId)).not.toHaveProperty('webchat');
    await q('UPDATE member_channel_scopes SET webchat=true WHERE account_id=$1 AND user_id=$2', [a.accountId, a.users.agent.userId]);
    expect(await setMemberChannels(owner, a.users.agent.userId, { mode: 'selected', whatsapp: [], instagram: [], webchat: false }, {}))
      .toEqual({ whatsapp: [], instagram: [] });
    expect(await allows(a.users.agent.userId, 'agent')).toBe(true);
    // Without a grant the WhatsApp number stays closed: the tick opens web chats only.
    expect((await q<{ ok: boolean }>("SELECT member_channel_allows($1,$2,'agent','whatsapp',$3,NULL) AS ok",
      [a.accountId, a.users.agent.userId, a.whatsappConfigId]))[0].ok).toBe(false);

    // The assignment trigger follows the same rule.
    const assign = () => q('UPDATE conversations SET assigned_agent_id=$1 WHERE id=$2', [a.users.agent.userId, conversation]);
    await assign();
    await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [conversation]);
    await q('UPDATE member_channel_scopes SET webchat=false WHERE account_id=$1 AND user_id=$2', [a.accountId, a.users.agent.userId]);
    await expect(assign()).rejects.toMatchObject({ code: '42501' });
    await setMemberChannels(owner, a.users.agent.userId, { mode: 'all' });

    // The channel count exists only while the switch is on.
    expect((await countInboxConversations(a.context, parseListQuery(new URLSearchParams()))).channels?.webchat).toBe(1);
    delete process.env.WEBCHAT_ENABLED;
    try { expect((await countInboxConversations(a.context, parseListQuery(new URLSearchParams()))).channels).not.toHaveProperty('webchat'); }
    finally { process.env.WEBCHAT_ENABLED = 'true'; }
  });

  it('shows the visit facts of a web chat to a member who can see it, and nothing for other chats', async () => {
    const visit = await withTenant(a.context, (tx) => getConversationVisit(tx, a.accountId, conversation));
    expect(visit).toMatchObject({ widget_name: 'W3', page_url: expect.stringContaining('shop.example.com/pricing'),
      referrer_host: 'google.com', utm: { source: 'newsletter', campaign: 'spring' } });
    expect(visit!.visits).toBeGreaterThanOrEqual(1);
    expect(await withTenant(a.context, (tx) => getConversationVisit(tx, a.accountId, a.conversationId))).toBeNull();
    expect(await withTenant(b.context, (tx) => getConversationVisit(tx, b.accountId, conversation))).toBeNull();
  });

  it('saves the visitor uploads setting and leaves the other settings alone', async () => {
    await q(`UPDATE web_widgets SET settings=settings || '{"keep":"me"}'::jsonb WHERE id=$1`, [wA.widgetId]);
    const ctx = { accountId: a.accountId, userId: a.users.owner.userId };
    await withTenant(a.context, (tx) => updateWidget(tx, ctx, wA.widgetId, { visitor_uploads: false }));
    let [row] = await q<{ settings: Record<string, unknown> }>('SELECT settings FROM web_widgets WHERE id=$1', [wA.widgetId]);
    expect(row.settings).toMatchObject({ visitor_uploads: false, keep: 'me' });
    await withTenant(a.context, (tx) => updateWidget(tx, ctx, wA.widgetId, { visitor_uploads: true }));
    [row] = await q<{ settings: Record<string, unknown> }>('SELECT settings FROM web_widgets WHERE id=$1', [wA.widgetId]);
    expect(row.settings.visitor_uploads).toBe(true);
  });
});
