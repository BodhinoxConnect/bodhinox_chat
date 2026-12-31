// v2.3-f piece F on a real PostgreSQL: the WhatsApp send and reaction routes refuse a Messenger chat by every branch before an intent
// exists (with the switch on the send route answers text and files on Messenger itself: composer-send.integration.test.ts), and the reports show it under its own key without a WhatsApp error code. The contact has a phone and the workspace a
// connected default number, so anything that fell back to WhatsApp would really send. Every request is caught here; nothing leaves.
import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));

import { POST as react } from '@/app/api/whatsapp/react/route';
import { POST as send } from '@/app/api/whatsapp/send/route';
import { failureReport } from '@/lib/analytics/failures';
import { parseRange } from '@/lib/analytics/range';
import { savedReportData } from '@/lib/analytics/saved-report-table';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { mediaObjectUrl } from '@/lib/storage/client';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const WEBP = Uint8Array.from([...'RIFF\x08\0\0\0WEBPVP8 '].map((char) => char.charCodeAt(0)));
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())('a Messenger chat never falls back to WhatsApp (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture;
  let chat = '', message = '', form = '', sticker = '';

  const call = async (route: (r: Request) => Promise<Response>, path: string, body: unknown) => {
    const res = await callRoute(route, await signedRequest(a.users.agent, 'POST', path, body));
    // ig_template answers in the Instagram shape: the code is in `error`.
    const json = await res.json();
    return { status: res.status, code: json.code ?? json.error };
  };
  const traces = async () => (await q(`SELECT (SELECT count(*)::int FROM outbound_intents WHERE account_id=$1) AS intents,
    (SELECT count(*)::int FROM messages WHERE account_id=$1) AS messages, (SELECT count(*)::int FROM message_reactions WHERE account_id=$1) AS reactions,
    (SELECT count(*)::int FROM whatsapp_form_sessions WHERE account_id=$1) AS sessions, (SELECT count(*)::int FROM conversations WHERE account_id=$1) AS chats`, [a.accountId]))[0];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'msgrfall' });
    a = pair.a;
    const seed = `${Date.now()}`;
    const [{ id: page }] = await q<{ id: string }>(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status)
      VALUES($1,$2,'Shop','enc-token',ARRAY['pages_messaging'],'active') RETURNING id`, [a.accountId, seed]);
    [{ id: chat }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id,last_message_at)
      VALUES($1,$2,$3,'messenger',$4,now()) RETURNING id`, [a.accountId, a.users.owner.userId, a.contactId, page]);
    [{ id: message }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
      VALUES($1,$2,'customer','text','hi',$3) RETURNING id`, [a.accountId, chat, `m_${seed}`]);
    [{ id: form }] = await q<{ id: string }>(`INSERT INTO whatsapp_forms(account_id,user_id,category,name,definition,status,meta_flow_id)
      VALUES($1,$3,'SURVEY','Lead','{}'::jsonb,'published',$2) RETURNING id`, [a.accountId, seed, a.users.owner.userId]);
    const key = `account-${a.accountId}/uploads/${seed}.webp`;
    await q(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,'chat-media',$2,'image/webp',16)`, [a.accountId, key]);
    sticker = mediaObjectUrl('chat-media', key);
  }, 120_000);
  beforeEach(() => {
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, name === 'S3_ENDPOINT' ? 'https://storage.example.invalid' : 'test-only');
    vi.stubEnv('INBOX_FORWARD_ENABLED', 'true');
    vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', 'true');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('nothing here may reach the network'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it.each(['', 'true'])('refuses every kind of send, and a reaction, with MESSENGER_ENABLED=%j', async (flag) => {
    vi.stubEnv('MESSENGER_ENABLED', flag);
    const before = await traces();
    const file = 'https://example.com/a.png';
    const refused = { status: 409, code: 'channel_not_supported' };
    // With the switch on these two are Messenger's own: this Page's token cannot be read, and the files are not in our storage.
    const own: Record<string, unknown> = flag ? { text: { status: 409, code: 'messenger_token_invalid' }, image: { status: 400, code: 'unsupported_media' },
      document: { status: 400, code: 'unsupported_media' }, audio: { status: 400, code: 'unsupported_media' } } : {};
    const bodies: Record<string, unknown>[] = [
      { message_type: 'text', content_text: 'Hello', channel: 'whatsapp' },
      { message_type: 'image', media_url: file },
      { message_type: 'document', media_url: file, filename: 'a.pdf' },
      { message_type: 'audio', media_url: file, voice: true },
      { message_type: 'template', template_name: 'msgrfall_tpl_a' },
      { message_type: 'interactive', interactive_payload: { kind: 'buttons', body: 'Pick', buttons: [{ id: 'y', title: 'Yes' }] } },
      { message_type: 'location', location: { latitude: 12.9, longitude: 77.6 } },
      { message_type: 'contacts', contacts: [{ contact_id: a.contactId }] },
      { message_type: 'form', form_id: form, form_cta: 'Open', content_text: 'Please fill in', client_request_id: a.contactId },
      { message_type: 'ig_template', template_id: form },
    ];
    for (const body of bodies)
      expect({ type: body.message_type, ...await call(send, '/api/whatsapp/send', { conversation_id: chat, ...body }) }).toEqual({ type: body.message_type, ...(own[String(body.message_type)] ?? refused) as object });
    // A sticker's file is checked first: this one is a small WebP in this workspace's own storage, so only the channel refuses it.
    const stored = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ ContentRange: 'bytes 0-15/16', Body: { transformToByteArray: async () => WEBP } }));
    expect(await call(send, '/api/whatsapp/send', { conversation_id: chat, message_type: 'sticker', media_url: sticker })).toEqual(refused);
    // With the switch on Messenger's own sender refuses the kind before it looks at the file.
    expect(stored).toHaveBeenCalledTimes(flag ? 0 : 1);
    // A WhatsApp message forwarded into the Messenger chat.
    expect(await call(send, '/api/whatsapp/send', { conversation_id: chat, forward_message_id: a.messageId })).toEqual({ status: 409, code: 'forward_target_unsupported' });
    expect(await call(react, '/api/whatsapp/react', { message_id: message, emoji: '👍' })).toEqual(refused);
    expect(await traces()).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports it under its own key, and a failed message there without a WhatsApp error code', async () => {
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status,error_code)
      VALUES($1,$2,'agent','text','x',$3,'failed',131047)`, [a.accountId, chat, `m_out_${Date.now()}`]);
    // A minute ahead: the range ends now, and the database's clock may run a little before ours.
    const range = parseRange({ preset: '7d' }, 'UTC', new Date(Date.now() + 60_000));
    const owner = a.context;
    const failed = await withTenant(owner, (tx) => failureReport(tx, a.accountId, range, {}, 'owner'));
    expect(failed.reasons.map((r) => [r.code, r.chat])).toEqual([[null, 1]]);
    const byChannel = (channel: 'all' | 'whatsapp') => withTenant(owner, (tx) =>
      savedReportData(tx, a.accountId, { name: 'x', metrics: ['new'], group: 'channel', channel }, range));
    expect((await byChannel('all')).rows.map((r) => [r.key, r.values.new])).toEqual([['whatsapp', 1], ['instagram', 0], ['messenger', 1]]);
    expect((await byChannel('whatsapp')).rows.map((r) => [r.key, r.values.new])).toEqual([['whatsapp', 1]]);
  });
});
