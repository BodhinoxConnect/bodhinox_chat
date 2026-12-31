// A real saved reply with a file (S12) through the real routes on PostgreSQL: saved, listed, sent as the list gives it,
// with the real session, checks and storage link. Only the call to Meta is a stand-in. Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const meta = vi.hoisted(() => ({ sendMediaMessage: vi.fn(async (args: Record<string, unknown>) => ({ messageId: `wamid.saved-${String(args.to)}` })) }));
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/meta-api')>()),
  ...meta,
}));

describe.skipIf(!fixtureDatabaseUrls())('sending a saved reply with a file on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const call = async (handler: (request: Request) => Promise<Response>, method: string, path: string, body?: unknown) => {
    const res = await callRoute(handler, await signedRequest(pair.a.users.agent, method, path, body));
    return { status: res.status, json: await res.json() };
  };
  const send = async (body: object) =>
    call((await import('./route')).POST, 'POST', '/api/whatsapp/send', { conversation_id: pair.a.conversationId, ...body });
  const messages = async () => (await q('SELECT count(*)::int AS n FROM messages WHERE account_id=$1', [pair.a.accountId]))[0].n;
  /** A library picture saved in a reply, as the list gives it to the website and the phone. */
  const savedReply = async () => {
    const { accountId } = pair.a, id = randomUUID();
    await q(`INSERT INTO media_objects(id,account_id,object_key,bucket,content_type,byte_size,in_library,original_name)
      VALUES($1,$2,$3,'chat-media','image/png',10,true,'menu.png')`, [id, accountId, `account-${accountId}/library/${id}.png`]);
    const { GET, POST } = await import('@/app/api/quick-replies/route');
    const made = await call(POST, 'POST', '/api/quick-replies', { title: 'Menu', kind: 'media', media_id: id, media_type: 'image', content_text: 'Our menu' });
    expect(made.status).toBe(201);
    const { json } = await call(GET, 'GET', '/api/quick-replies');
    const reply = json.quick_replies.find((row: { id: string }) => row.id === made.json.quick_reply.id);
    return { id, body: { message_type: reply.media.type, media_url: reply.media.url, filename: reply.media.filename, content_text: reply.content_text } };
  };

  beforeAll(async () => {
    vi.stubEnv('QUICK_REPLY_MEDIA_ENABLED', 'true');
    // Enough to sign a link; nothing is fetched.
    for (const [name, value] of Object.entries({ S3_BUCKET: 'test-bucket', S3_REGION: 'us-east-1', S3_ENDPOINT: 'http://storage.invalid', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test' })) vi.stubEnv(name, value);
    pair = await createTenantPair({ label: 'savedreply' });
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'customer','text','hi','delivered')",
      [pair.a.accountId, pair.a.conversationId]);
  });
  beforeEach(() => { meta.sendMediaMessage.mockClear(); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('sends the picture with its caption and stores it as one sent message', async () => {
    const { id, body } = await savedReply();
    const res = await send(body);
    expect(res, JSON.stringify(res.json)).toMatchObject({ status: 200, json: { success: true } });
    expect(meta.sendMediaMessage).toHaveBeenCalledTimes(1);
    const sent = meta.sendMediaMessage.mock.calls[0][0];
    expect(sent).toMatchObject({ kind: 'image', caption: 'Our menu', filename: 'menu.png' });
    expect(String(sent.link)).toMatch(new RegExp(`^http.*storage\\.invalid.*${id}.*Signature=`));
    const [row] = await q('SELECT content_type, content_text, media_url, status, message_id FROM messages WHERE id=$1 AND account_id=$2', [res.json.message_id, pair.a.accountId]);
    expect(row).toMatchObject({ content_type: 'image', content_text: 'Our menu', media_url: body.media_url, status: 'sent', message_id: expect.stringMatching(/^wamid\.saved-/) });
  });

  it('refuses it once the file left the library, with nothing sent or stored', async () => {
    const { id, body } = await savedReply();
    await q('UPDATE media_objects SET in_library=false WHERE id=$1', [id]);
    const before = await messages();
    expect(await send(body)).toMatchObject({ status: 409, json: { code: 'media_unavailable' } });
    expect(meta.sendMediaMessage).not.toHaveBeenCalled();
    expect(await messages()).toBe(before);
  });
});
