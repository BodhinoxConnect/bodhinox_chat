// A02 (244, 226) on PostgreSQL: contact cards, stickers and voice messages through the real send route, and received
// cards and "played" through the real webhook code. Only the session, Meta (fetch) and the file storage are stand-ins.
import { randomUUID } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ session: {} as Record<string, unknown>, account: '' }));
vi.mock('@/lib/auth/session', async (original) => ({ ...(await original<object>()), requireSession: async () => h.session, resolveSession: async () => h.session }));
vi.mock('@/lib/repositories/routing', () => ({ resolveWhatsAppAccount: async () => h.account, resolveWabaAccount: async () => null }));

import { POST as send } from '@/app/api/whatsapp/send/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { executeQuery } from '@/lib/repositories/crm';
import { mediaObjectUrl } from '@/lib/storage/client';
import { encrypt } from './encryption';
import { applyProviderStatus } from './ingest';
import { processWebhook } from './process-webhook';

const ownerUrl = process.env.TEST_DATABASE_URL, appUrl = process.env.TEST_APP_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), maskedA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-7), phoneNumberId = `83${seed}1`;
let owner: pg.Client, configId = '', serial = 0;
const rows = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const digits = () => `9197${seed}${String(++serial).padStart(3, '0').slice(-3)}`;
const as = (userId: string, role: string) => { h.session = { accountId: A, userId, role, sessionId: 's', user: { id: userId } }; };

async function contact(account: string, user: string, name: string, phone = digits()) {
  return { id: (await rows('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text', [account, user, phone, name]))[0].id as string, phone, name };
}
async function chat(contactId: string, lastCustomer: string | null = '1 hour') {
  const [c] = await rows("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status) VALUES($1,$2,$3,$4,'open') RETURNING id::text", [A, ownerA, contactId, configId]);
  if (lastCustomer) await rows("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,now()-$4::interval)",
    [A, c.id, `wamid.in${seed}${++serial}`, lastCustomer]);
  return c.id as string;
}

const calls: { url: string; body: Record<string, unknown> }[] = [];
const files = new Map<string, Uint8Array>();
async function file(bytes: Uint8Array, type: string, account = A) {
  const key = `account-${account}/${randomUUID()}`;
  await rows('INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size) VALUES($1,$2,$3,$4,$5,$6)',
    [account, account === A ? ownerA : ownerB, 'chat-media', key, type, bytes.length]);
  files.set(`${account}/chat-media/${key}`, bytes);
  return mediaObjectUrl('chat-media', key);
}
const webp = (size: number, moving = false) => {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode('RIFF....WEBPVP8X'));
  bytes[20] = moving ? 2 : 0;
  return bytes;
};
const opus = (channels = 1) => {
  const bytes = new Uint8Array(900);
  bytes.set(new TextEncoder().encode('OggS'));
  bytes.set(new TextEncoder().encode('OpusHead'), 28);
  bytes[37] = channels;
  return bytes;
};
async function post(body: Record<string, unknown>) {
  const res = await send(new Request('http://localhost/api/whatsapp/send', { method: 'POST', body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
const stored = async (id: unknown) => (await rows('SELECT content_type,content_text,media_url,interactive_payload,status FROM messages WHERE id=$1', [id]))[0];
const list = (id: string) => rows('SELECT last_message_text,unread_count FROM conversations WHERE id=$1', [id]).then((r) => r[0]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp extras (A02)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if ((await rows('SELECT current_database() AS name'))[0].name !== 'bodhinox_test') throw new Error('Requires the isolated bodhinox_test database');
    await rows("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Extras test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, agentA, maskedA, viewerA, ownerB]]);
    await rows("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Extras A',$2),($3,'Extras B',$4)", [A, ownerA, B, ownerB]);
    await rows(`INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES($1,$2,'owner',false),($1,$3,'agent',false),($1,$4,'agent',true),($1,$5,'viewer',false),($6,$7,'owner',false)`,
      [A, ownerA, agentA, maskedA, viewerA, B, ownerB]);
    configId = (await rows("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,connected_at) VALUES($1,$2,$3,$4,'connected',now()) RETURNING id::text",
      [A, ownerA, phoneNumberId, encrypt('test-only-token')]))[0].id;
    h.account = A;
  });
  beforeEach(() => {
    vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', 'true');
    for (const [name, value] of [['S3_BUCKET', 'b'], ['S3_ENDPOINT', 'http://127.0.0.1:1'], ['S3_REGION', 'auto'], ['S3_ACCESS_KEY_ID', 'test'], ['S3_SECRET_ACCESS_KEY', 'test']]) vi.stubEnv(name, value);
    as(agentA, 'agent');
    calls.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body as string) : {} });
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out${seed}${++serial}` }] }), { status: 200 });
    }));
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      const input = (command as { input: { Key: string; Range?: string } }).input, bytes = files.get(input.Key);
      if (!bytes) throw new Error('NoSuchKey');
      return { Body: { transformToByteArray: async () => bytes.slice(0, 64) }, ContentLength: Math.min(64, bytes.length), ContentRange: `bytes 0-63/${bytes.length}` } as never;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await rows('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await rows('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await rows('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, maskedA, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('contact cards', () => {
    it('sends a saved contact and a typed card: the number comes from the database, wa_id only for someone who wrote to us', async () => {
      const customer = await contact(A, ownerA, 'Customer'), known = await contact(A, ownerA, 'Known Kiran'), fresh = await contact(A, ownerA, 'Fresh Farah');
      const id = await chat(customer.id);
      await chat(known.id);
      const res = await post({ conversation_id: id, message_type: 'contacts', content_text: 'ignored', contacts: [{ contact_id: known.id, phone: '+15550001111', name: 'Forged' },
        { contact_id: fresh.id }, { name: 'By hand', phone: '+91 22 1234 5678', company: 'Desk' }] });
      expect(res).toMatchObject({ status: 200, body: { success: true, message_id: expect.any(String), whatsapp_message_id: expect.any(String) } });
      expect(calls).toHaveLength(1);
      expect(calls[0].body).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: customer.phone, type: 'contacts', contacts: [
        { name: { formatted_name: 'Known Kiran', first_name: 'Known Kiran' }, phones: [{ phone: `+${known.phone}`, wa_id: known.phone }] },
        { name: { formatted_name: 'Fresh Farah', first_name: 'Fresh Farah' }, phones: [{ phone: `+${fresh.phone}` }] },
        { name: { formatted_name: 'By hand', first_name: 'By hand' }, org: { company: 'Desk' }, phones: [{ phone: '+912212345678' }] }] });
      expect(await stored(res.body.message_id)).toEqual({ content_type: 'interactive', content_text: 'Known Kiran, Fresh Farah, By hand', media_url: null, status: 'sent',
        interactive_payload: { contacts: [{ name: 'Known Kiran', phones: [{ phone: `+${known.phone}`, wa_id: known.phone }] },
          { name: 'Fresh Farah', phones: [{ phone: `+${fresh.phone}` }] }, { name: 'By hand', company: 'Desk', phones: [{ phone: '+912212345678' }] }] } });
      expect((await list(id)).last_message_text).toBe('Known Kiran, Fresh Farah, By hand');
    });

    it("refuses another workspace's contact, a masked member's saved contact, a viewer, a bad card and a closed window, before Meta is called", async () => {
      const mine = await contact(A, ownerA, 'Mine'), foreign = await contact(B, ownerB, 'Foreign');
      const id = await chat(mine.id), closed = await chat((await contact(A, ownerA, 'Late')).id, '25 hours');
      const cards = (contacts: unknown, conversation_id: string | undefined = id) => post({ conversation_id, message_type: 'contacts', contacts });
      expect(await cards([{ contact_id: foreign.id }])).toMatchObject({ status: 404, body: { code: 'contact_not_found' } });
      expect(await cards([{ contact_id: mine.id }, { contact_id: randomUUID() }])).toMatchObject({ status: 404 });
      expect(await cards([{ name: 'x' }])).toMatchObject({ status: 400, body: { code: 'contacts_invalid' } });
      expect(await cards(undefined)).toMatchObject({ status: 400, body: { code: 'contacts_invalid' } });
      expect(await cards([{ contact_id: mine.id }], closed)).toMatchObject({ status: 409, body: { code: 'window_closed' } });
      expect((await post({ contact_id: mine.id, message_type: 'contacts', contacts: [{ contact_id: mine.id }] })).status).toBe(400);
      as(viewerA, 'viewer');
      expect((await cards([{ contact_id: mine.id }])).status).toBe(403);
      as(maskedA, 'agent');
      const masked = await cards([{ contact_id: mine.id }]);
      expect(masked).toMatchObject({ status: 403, body: { code: 'phone_masked' } });
      expect(JSON.stringify(masked)).not.toContain(mine.phone);
      expect(calls).toHaveLength(0);
      expect(await rows("SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [id])).toHaveLength(0);
      // What a masked member types is their own.
      expect((await cards([{ name: 'By hand', phone: '+912212345678' }])).status).toBe(200);
    });

    it('a masked member reads the numbers on a card masked, everyone else whole', async () => {
      const customer = await contact(A, ownerA, 'Reader'), shared = await contact(A, ownerA, 'Shared'), unnamed = await contact(A, ownerA, '');
      const id = await chat(customer.id);
      expect((await post({ conversation_id: id, message_type: 'contacts', contacts: [{ contact_id: shared.id }, { contact_id: unnamed.id }] })).status).toBe(200);
      const read = async (userId: string) => JSON.stringify(await executeQuery(
        { resource: 'messages', operation: 'select', projection: '*', filters: [{ field: 'conversation_id', op: 'eq', value: id }] } as never, { accountId: A, userId, role: 'agent' }, true));
      expect(await read(agentA)).toContain(shared.phone);
      const masked = await read(maskedA);
      expect(masked).toContain('Shared');
      expect(masked).not.toContain(shared.phone);
      expect(masked).not.toContain(unnamed.phone);
      expect((await list(id)).last_message_text).toBe('Shared');
    });
  });

  describe('stickers and voice messages', () => {
    it('sends a WebP file as a sticker and stores it as a picture marked as one', async () => {
      const customer = await contact(A, ownerA, 'Sticker'), id = await chat(customer.id);
      for (const bytes of [webp(100 * 1024), webp(500 * 1024, true)]) {
        const media_url = await file(bytes, 'image/webp');
        calls.length = 0;
        const res = await post({ conversation_id: id, message_type: 'sticker', media_url, content_text: 'no caption', filename: 'x.webp' });
        expect(res.status).toBe(200);
        expect(calls[0].body).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: customer.phone, type: 'sticker', sticker: { link: expect.stringMatching(/^http/) } });
        expect(await stored(res.body.message_id)).toEqual({ content_type: 'image', content_text: null, media_url, interactive_payload: { sticker: true }, status: 'sent' });
        expect((await list(id)).last_message_text).toBe('[image]');
      }
    });

    it('refuses a file that is no WebP, too large, of another workspace, not in our storage or not readable now', async () => {
      const id = await chat((await contact(A, ownerA, 'Bad sticker')).id);
      const sticker = (media_url: unknown) => post({ conversation_id: id, message_type: 'sticker', media_url });
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
      for (const url of [await file(png, 'image/webp'), await file(webp(900), 'image/png'), await file(webp(900), 'image/webp', B), 'https://example.com/a.webp',
        '/api/media/object?bucket=support-files&key=x', mediaObjectUrl('chat-media', `account-${A}/${randomUUID()}`)])
        expect(await sticker(url), url).toMatchObject({ status: 400, body: { code: 'sticker_invalid' } });
      expect(await sticker(await file(webp(100 * 1024 + 1), 'image/webp'))).toMatchObject({ status: 400, body: { code: 'sticker_too_large' } });
      expect(await sticker(await file(webp(500 * 1024 + 1, true), 'image/webp'))).toMatchObject({ status: 400, body: { code: 'sticker_too_large' } });
      expect(await sticker(undefined)).toMatchObject({ status: 400, body: { code: 'bad_request' } });
      const gone = await file(webp(900), 'image/webp');
      files.clear();
      expect(await sticker(gone)).toMatchObject({ status: 503 });
      expect(calls).toHaveLength(0);
    });

    it('forwards a sticker, sent or received, as a sticker, and never a contact card', async () => {
      vi.stubEnv('INBOX_FORWARD_ENABLED', 'true');
      const from = await chat((await contact(A, ownerA, 'Forward from')).id), target = await contact(A, ownerA, 'Forward to'), to = await chat(target.id);
      const add = async (type: string, sender: string, media_url: string | null, media_type: string | null, payload: object | null) =>
        (await rows('INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,media_type,interactive_payload,message_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id::text',
          [A, from, sender, type, payload && 'contacts' in payload ? 'Asha' : null, media_url, media_type, payload, `wamid.fw${seed}${++serial}`]))[0].id as string;
      const forward = (forward_message_id: string) => post({ conversation_id: to, forward_message_id });
      const sent = await add('image', 'agent', await file(webp(900), 'image/webp'), null, { sticker: true });
      const received = await add('image', 'customer', await file(webp(900), 'image/webp'), 'image/webp', null);
      const heavy = await add('image', 'customer', await file(webp(100 * 1024 + 1), 'image/webp'), 'image/webp', null);
      const card = await add('interactive', 'customer', null, null, { contacts: [{ name: 'Asha', phones: [{ phone: '+919876543210' }] }] });
      for (const id of [sent, received]) {
        const res = await forward(id);
        expect(res.status).toBe(200);
        expect(calls.at(-1)!.body).toMatchObject({ to: target.phone, type: 'sticker', sticker: { link: expect.any(String) } });
        expect(await stored(res.body.message_id)).toMatchObject({ content_type: 'image', interactive_payload: { sticker: true } });
      }
      expect(await forward(heavy)).toMatchObject({ status: 400, body: { code: 'sticker_too_large' } });
      expect(await forward(card)).toMatchObject({ status: 409, body: { code: 'message_not_forwardable' } });
      vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', 'false');
      for (const id of [sent, received, card]) expect(await forward(id)).toMatchObject({ status: 409, body: { code: 'message_not_forwardable' } });
      expect(calls).toHaveLength(2);
    });

    it('sends a recording as a voice message with its codec named, and any other sound as before', async () => {
      const id = await chat((await contact(A, ownerA, 'Voice')).id);
      const audio = async (media_url: string, extra: Record<string, unknown> = {}) => {
        calls.length = 0;
        expect((await post({ conversation_id: id, message_type: 'audio', media_url, ...extra })).status).toBe(200);
        return calls[0].body.audio as { link: string; voice?: boolean };
      };
      const recording = await file(opus(), 'audio/ogg');
      const voice = await audio(recording, { voice: true });
      expect(voice).toEqual({ link: expect.any(String), voice: true });
      expect(new URL(voice.link).searchParams.get('response-content-type')).toBe('audio/ogg; codecs=opus');
      for (const plain of [await audio(recording), await audio(recording, { voice: 'true' }), await audio(await file(opus(2), 'audio/ogg'), { voice: true }),
        await audio(await file(new Uint8Array(900), 'audio/mpeg'), { voice: true })]) {
        expect(plain).toEqual({ link: expect.any(String) });
        expect(new URL(plain.link).searchParams.has('response-content-type')).toBe(false);
      }
    });
  });

  const webhook = (message: Record<string, unknown>, from: string) => processWebhook({ entry: [{ id: '1', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '1', phone_number_id: phoneNumberId }, contacts: [{ profile: { name: 'Sender' }, wa_id: from }],
    messages: [{ from, id: `wamid.card${seed}${++serial}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] } as never);
  const inbound = (conversationId: string) => rows(`SELECT m.id::text AS id, m.content_type,m.content_text,m.interactive_payload,j.payload FROM messages m JOIN jobs j ON j.dedupe_key='inbound:'||m.id
    WHERE m.conversation_id=$1 AND m.sender_type='customer' ORDER BY m.arrival_sequence DESC LIMIT 1`, [conversationId]).then((r) => r[0]);
  const card = { type: 'contacts', contacts: [{ name: { formatted_name: 'STOP' }, phones: [{ phone: '+91 98', wa_id: '919812345678' }] }] };

  describe('received cards', () => {
    it('stores the card with its names, and gives the job no text to act on', async () => {
      const customer = await contact(A, ownerA, 'Sender'), id = await chat(customer.id);
      await webhook(card, customer.phone);
      const row = await inbound(id);
      expect(row).toMatchObject({ content_type: 'interactive', content_text: 'STOP', interactive_payload: { contacts: [{ name: 'STOP', phones: [{ phone: '+91 98', wa_id: '919812345678' }] }] } });
      expect(row.payload).toMatchObject({ kind: 'message', contentType: 'interactive', contentText: null, interactiveReplyId: null, contactCard: true });
      expect(await list(id)).toEqual({ last_message_text: 'STOP', unread_count: 1 });
      // Nothing usable in it: still a card, never the text for an unknown message.
      await webhook({ type: 'contacts' }, customer.phone);
      expect(await inbound(id)).toMatchObject({ content_type: 'interactive', content_text: null, interactive_payload: { contacts: [] } });
    });

    it('with the switch off it is an unsupported message, as before', async () => {
      vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', '');
      const customer = await contact(A, ownerA, 'Sender'), id = await chat(customer.id);
      await webhook(card, customer.phone);
      const row = await inbound(id);
      expect(row).toMatchObject({ content_type: 'text', content_text: '[Unsupported message type: contacts]', interactive_payload: null });
      expect(row.payload.contentText).toBe('[Unsupported message type: contacts]');
      expect(row.payload).not.toHaveProperty('contactCard');
    });
  });

  describe('"played"', () => {
    const at = (seconds: number) => new Date(1_800_000_000_000 + seconds * 1000);
    const status = (id: string, name: string, seconds: number) => applyProviderStatus(A, { id, status: name, timestamp: String(at(seconds).getTime() / 1000) });
    const times = async (id: string) => (await rows('SELECT status,read_at,played_at FROM messages WHERE message_id=$1', [id]))[0];
    async function voice() {
      const wamid = `wamid.voice${seed}${++serial}`, id = await chat((await contact(A, ownerA, 'Player')).id);
      await rows("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,message_id,status) VALUES($1,$2,'agent','audio',$3,'delivered')", [A, id, wamid]);
      return { wamid, id };
    }

    it('counts as read, keeps the first play, and is safe twice, late and before "read"', async () => {
      const { wamid } = await voice();
      await status(wamid, 'played', 20);
      expect(await times(wamid)).toEqual({ status: 'read', read_at: at(20), played_at: at(20) });
      await status(wamid, 'played', 90);
      await status(wamid, 'read', 10);
      await status(wamid, 'delivered', 5);
      expect(await times(wamid)).toEqual({ status: 'read', read_at: at(20), played_at: at(20) });
      const jobs = await rows("SELECT payload->>'status' AS status FROM jobs WHERE tenant_id=$1 AND payload->>'metaMessageId'=$2", [A, wamid]);
      expect(jobs).toEqual([{ status: 'read' }]);

      const second = (await voice()).wamid;
      await status(second, 'read', 10);
      await status(second, 'played', 30);
      expect(await times(second)).toEqual({ status: 'read', read_at: at(10), played_at: at(30) });
    });

    it('moves a campaign recipient to read, and never back from replied', async () => {
      const [broadcast] = await rows("INSERT INTO broadcasts(account_id,user_id,name,template_name) VALUES($1,$2,'Voice','t') RETURNING id", [A, ownerA]);
      for (const [before, after] of [['delivered', 'read'], ['replied', 'replied']]) {
        const { wamid } = await voice(), person = await contact(A, ownerA, 'Recipient');
        await rows('INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,whatsapp_message_id,status) VALUES($1,$2,$3,$4,$5)', [A, broadcast.id, person.id, wamid, before]);
        await status(wamid, 'played', 20);
        expect(await rows('SELECT status FROM broadcast_recipients WHERE whatsapp_message_id=$1', [wamid])).toEqual([{ status: after }]);
      }
    });

    it('changes nothing for a failed message, another workspace or with the switch off', async () => {
      const { wamid } = await voice();
      await expect(applyProviderStatus(B, { id: wamid, status: 'played', timestamp: '1800000000' }, at(100))).resolves.toBeUndefined();
      vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', '');
      await status(wamid, 'played', 20);
      expect(await times(wamid)).toEqual({ status: 'delivered', read_at: null, played_at: null });
    });
  });

  it('with the switch off the new kinds are unknown and every payload is the one of today', async () => {
    vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', '');
    const customer = await contact(A, ownerA, 'Off'), id = await chat(customer.id);
    for (const [message_type, extra] of [['contacts', { contacts: [{ contact_id: customer.id }] }], ['sticker', { media_url: await file(webp(900), 'image/webp') }]] as const)
      expect(await post({ conversation_id: id, message_type, ...extra })).toEqual({ status: 400, body: { error: `Unsupported message_type "${message_type}"`, code: 'bad_request' } });
    const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: customer.phone };
    const S3 = vi.mocked(S3Client.prototype.send);
    S3.mockClear();
    for (const [body, sent] of [
      [{ message_type: 'text', content_text: 'Hi' }, { type: 'text', text: { body: 'Hi' } }],
      [{ message_type: 'audio', media_url: await file(opus(), 'audio/ogg'), voice: true }, { type: 'audio', audio: { link: expect.not.stringContaining('response-content-type') } }],
      [{ message_type: 'image', media_url: 'https://example.com/a.png', content_text: 'Look' }, { type: 'image', image: { link: 'https://example.com/a.png', caption: 'Look' } }],
      [{ message_type: 'location', location: { latitude: 1, longitude: 2 } }, { type: 'location', location: { latitude: 1, longitude: 2 } }],
    ] as const) {
      calls.length = 0;
      expect((await post({ conversation_id: id, contacts: [{ name: 'x' }], ...body })).status).toBe(200);
      expect(calls.map((c) => c.body)).toEqual([{ ...base, ...sent }]);
    }
    expect(S3).not.toHaveBeenCalled();
  });
});
