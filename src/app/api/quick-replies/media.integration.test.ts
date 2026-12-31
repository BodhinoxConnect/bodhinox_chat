// Real-database proof for saved replies with a file (S12): only a file of this workspace's media library is taken, on save
// and on send; deleting it leaves the reply without a file; text and button replies are the same as before; off = refused.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ctx: { accountId: '', userId: '', role: 'agent' as 'agent' | 'viewer' } }));
vi.mock('@/lib/auth/account', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/account')>();
  const current = async () => {
    const { createScopedClient } = await import('@/lib/data/server');
    return { ...h.ctx, db: createScopedClient(h.ctx), account: { id: h.ctx.accountId, name: 'Files' } };
  };
  return {
    ...real,
    getCurrentAccount: current,
    requireRole: async () => {
      if (h.ctx.role === 'viewer') throw new real.ForbiddenError('no');
      return current();
    },
  };
});

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { prepareLibraryDelete } from '@/lib/inbox/media-library';
import { assertReplyMediaSendable } from '@/lib/inbox/quick-reply-media';
import { mediaObjectUrl } from '@/lib/storage/client';
import { executeQuery } from '@/lib/repositories/crm';
import { DELETE, PATCH } from './[id]/route';
import { GET, POST } from './route';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const file = async (account: string, type = 'image/png', extra: { library?: boolean; name?: string } = {}) => {
  const id = randomUUID(), key = `account-${account}/library/${id}.bin`;
  await q('INSERT INTO media_objects(id,account_id,object_key,bucket,content_type,byte_size,in_library,original_name) VALUES($1,$2,$3,$4,$5,10,$6,$7)',
    [id, account, key, 'chat-media', type, extra.library ?? true, extra.name ?? 'menu.png']);
  return { id, key, url: mediaObjectUrl('chat-media', key) };
};
const create = async (body: object) => {
  const res = await POST(new Request('http://localhost/api/quick-replies', { method: 'POST', body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const patch = async (id: string, body: object) =>
  (await PATCH(new Request(`http://localhost/api/quick-replies/${id}`, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })).status;
const list = async () => (await (await GET()).json()) as { quick_replies: Record<string, unknown>[]; media_enabled?: boolean };
const media = (id: string, extra: object = {}) => ({ title: 'Menu', kind: 'media', media_id: id, media_type: 'image', ...extra });
const agent = () => ({ accountId: A, userId: userA, role: 'agent' as const });
const sendable = (url: unknown) => assertReplyMediaSendable(agent(), url).then(() => true, (e) => e.status);

describe.skipIf(!ownerUrl || !appUrl)('saved replies with a file on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const [account, user] of [[A, userA], [B, userB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Files','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Files',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    }
  });
  beforeEach(async () => {
    vi.stubEnv('QUICK_REPLY_MEDIA_ENABLED', 'true');
    h.ctx = agent();
    await q('DELETE FROM quick_replies WHERE account_id = ANY($1::uuid[])', [[A, B]]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('saves a library file with a caption and gives it to every member, never its storage key on its own', async () => {
    const png = await file(A);
    const made = await create(media(png.id, { content_text: ' Our menu ' }));
    expect(made.status).toBe(201);
    const expected = { title: 'Menu', kind: 'media', content_text: 'Our menu', media_id: png.id, media_type: 'image', media: { type: 'image', url: png.url, filename: 'menu.png' } };
    expect(made.body.quick_reply).toMatchObject(expected);
    h.ctx.role = 'viewer';
    const seen = await list();
    expect(seen.media_enabled).toBe(true);
    expect(seen.quick_replies).toEqual([expect.objectContaining(expected)]);
    expect((await create(media(png.id))).status).toBe(403);
  });

  it("refuses another workspace's file, one outside the library, a wrong type, a long caption and no file", async () => {
    const [foreign, loose, pdf] = [await file(B), await file(A, 'image/png', { library: false }), await file(A, 'application/pdf')];
    for (const body of [media(foreign.id), media(loose.id), media(pdf.id), media(randomUUID()), media('x'), { title: 'Menu', kind: 'media' },
      media(pdf.id, { media_type: 'document', content_text: 'x'.repeat(1025) })])
      expect((await create(body)).status, JSON.stringify(body).slice(0, 120)).toBe(400);
    expect((await create(media(pdf.id, { media_type: 'document' }))).status).toBe(201);
    const [reply] = (await list()).quick_replies;
    expect(await patch(String(reply.id), media(foreign.id))).toBe(400);
    expect((await list()).quick_replies).toEqual([reply]);
    // The key itself keeps the file inside the workspace, whatever the code does.
    await expect(withTenant(agent(), (tx) => tx.$executeRaw`UPDATE quick_reply_media SET media_id=${foreign.id}::uuid WHERE account_id=${A}::uuid`)).rejects.toThrow(/quick_reply_media_file_fkey|foreign key/i);
  });

  it('changes name and caption alone, another file, and text into a file and back', async () => {
    const [one, two] = [await file(A), await file(A, 'audio/ogg', { name: 'hello.ogg' })];
    const id = (await create({ title: 'Hours', kind: 'text', content_text: 'Open 9 to 5' })).body.quick_reply.id;
    expect(await patch(id, media(one.id))).toBe(200);
    expect(await patch(id, { title: 'New name', content_text: 'New caption' })).toBe(200);
    expect((await list()).quick_replies[0]).toMatchObject({ title: 'New name', content_text: 'New caption', media_id: one.id });
    // Audio carries no caption.
    expect(await patch(id, media(two.id, { media_type: 'audio', content_text: 'dropped' }))).toBe(200);
    expect((await list()).quick_replies[0]).toMatchObject({ content_text: null, media: { type: 'audio', filename: 'hello.ogg' } });
    expect(await patch(id, { kind: 'text', content_text: 'Text again' })).toBe(200);
    expect(await q('SELECT 1 FROM quick_reply_media WHERE quick_reply_id=$1', [id])).toEqual([]);
    expect(await patch(randomUUID(), media(one.id))).toBe(404);
    const other = (await q("INSERT INTO quick_replies(account_id,user_id,title,content_text) VALUES($1,$2,'B','B') RETURNING id::text", [B, userB]))[0].id;
    expect(await patch(other, media(one.id))).toBe(404);
  });

  it('keeps the reply without its file once the file leaves the library, and refuses to send that file', async () => {
    const [kept, removed] = [await file(A, 'image/png', { name: 'kept.png' }), await file(A)];
    await create(media(kept.id, { title: 'Kept', content_text: 'Caption' }));
    await create(media(removed.id, { title: 'Removed' }));
    expect(await sendable(kept.url)).toBe(true);
    // A message of the last days still shows the first file, so it is only hidden; the second one is really deleted.
    await q("UPDATE media_objects SET retain_until=now() + interval '1 day' WHERE id=$1", [kept.id]);
    const admin = { userId: userA, role: 'admin' as const };
    expect(await withTenant({ ...agent(), role: 'admin' }, (tx) => prepareLibraryDelete(tx, A, kept.id, admin))).toMatchObject({ outcome: 'hidden' });
    expect(await withTenant({ ...agent(), role: 'admin' }, (tx) => prepareLibraryDelete(tx, A, removed.id, admin))).toMatchObject({ outcome: 'remove' });
    await withTenant(agent(), (tx) => tx.$executeRaw`DELETE FROM media_objects WHERE account_id=${A}::uuid AND id=${removed.id}::uuid`);
    const rows = (await list()).quick_replies;
    expect(rows.map((r) => [r.title, r.content_text, r.media_id, r.media_type, r.media])).toEqual([['Removed', null, null, null, null], ['Kept', 'Caption', null, null, null]]);
    expect(await sendable(kept.url)).toBe(409);
    expect(await sendable(`http://localhost:3000${kept.url}`)).toBe(409);
    expect(await sendable(removed.url)).toBe(409);
    // Another file makes it whole again.
    expect(await patch(String(rows[1].id), media((await file(A)).id))).toBe(200);
    expect((await list()).quick_replies[1].media).toMatchObject({ type: 'image' });
  });

  it('keeps the caption limit when the edit does not name the kind, on both routes, and leaves long text replies alone', async () => {
    const id = (await create(media((await file(A)).id, { content_text: 'Short' }))).body.quick_reply.id;
    const text = (await create({ title: 'Long', kind: 'text', content_text: 'Hello' })).body.quick_reply.id;
    const crm = (row: string, content_text: string) => executeQuery({ resource: 'quick_replies', operation: 'update', values: { content_text },
      filters: [{ field: 'id', op: 'eq', value: row }] }, agent(), true);
    // 1,026 as WhatsApp's limit is counted here, 513 for the database.
    for (const long of ['x'.repeat(1025), '\u{1F600}'.repeat(513)]) {
      expect(await patch(id, { content_text: long })).toBe(400);
      expect((await crm(id, long)).error).toMatchObject({ code: 'caption_too_long' });
    }
    expect((await q('SELECT content_text FROM quick_replies WHERE id=$1', [id]))[0].content_text).toBe('Short');
    expect(await patch(id, { content_text: 'x'.repeat(1024) })).toBe(200);
    expect((await crm(id, 'y'.repeat(1024))).error).toBeNull();
    expect(await patch(text, { content_text: 'x'.repeat(2000) })).toBe(200);
    expect((await crm(text, 'y'.repeat(2000))).error).toBeNull();
  });

  it('forgets the file of a reply that became text while the switch was off', async () => {
    const png = await file(A);
    const id = (await create(media(png.id))).body.quick_reply.id;
    vi.stubEnv('QUICK_REPLY_MEDIA_ENABLED', '');
    expect(await patch(id, { kind: 'text', content_text: 'Text now' })).toBe(200);
    vi.stubEnv('QUICK_REPLY_MEDIA_ENABLED', 'true');
    // The old link is still there, but no media reply uses the file.
    expect(await q('SELECT 1 FROM quick_reply_media WHERE quick_reply_id=$1', [id])).toHaveLength(1);
    await q('UPDATE media_objects SET in_library=false WHERE id=$1', [png.id]);
    expect(await sendable(png.url)).toBe(true);
    // Another reply that does use it is still refused.
    await q('UPDATE media_objects SET in_library=true WHERE id=$1', [png.id]);
    await create(media(png.id));
    await q('UPDATE media_objects SET in_library=false WHERE id=$1', [png.id]);
    expect(await sendable(png.url)).toBe(409);
  });

  it("refuses another workspace's library file on send, and leaves every other address to its own checks", async () => {
    expect(await sendable((await file(B)).url)).toBe(409);
    const upload = mediaObjectUrl('chat-media', `account-${A}/1700000000000-photo.png`);
    // A file nobody saved in a reply may leave the library and still be sent again.
    const unused = await file(A, 'image/png', { library: false });
    for (const url of [upload, unused.url, 'https://example.com/a.png', undefined, 'http://['])
      expect(await sendable(url), String(url)).toBe(true);
  });

  it('keeps a media reply private to its owner, and holds no list of files (with A02)', async () => {
    vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', 'true');
    const other = randomUUID();
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Files','test-only-hash')", [other, `${other}@example.invalid`]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin')", [A, other]);
    const [png, next] = [await file(A), await file(A)];
    const { id, owner_user_id } = (await create(media(png.id, { private: true }))).body.quick_reply;
    expect(owner_user_id).toBe(userA);
    expect(await create(media(png.id, { file_ids: [png.id] }))).toMatchObject({ status: 400, body: { code: 'files_text_only' } });
    // Another member neither sees it nor turns it into something else, not even an admin; its file stays.
    h.ctx = { ...agent(), userId: other };
    expect((await list()).quick_replies).toEqual([]);
    expect(await patch(id, media(next.id))).toBe(404);
    expect(await patch(id, { kind: 'text', content_text: 'Taken' })).toBe(404);
    h.ctx = agent();
    expect((await list()).quick_replies[0]).toMatchObject({ media_id: png.id, owner_user_id: userA });
    // A change of the file alone keeps it private; sharing is for good.
    expect(await patch(id, media(next.id))).toBe(200);
    expect((await list()).quick_replies[0]).toMatchObject({ media_id: next.id, owner_user_id: userA });
    expect(await patch(id, media(next.id, { private: false }))).toBe(200);
    expect(await patch(id, media(next.id, { private: true }))).toBe(409);
    expect((await list()).quick_replies[0]).toMatchObject({ owner_user_id: null });
    // A text reply with files that becomes a media reply keeps none of them, and one that becomes text loses its file.
    const text = (await create({ title: 'Files', kind: 'text', content_text: 'x', file_ids: [png.id] })).body.quick_reply.id;
    expect(await patch(text, media(png.id))).toBe(200);
    expect((await q('SELECT files FROM quick_replies WHERE id=$1', [text]))[0].files).toEqual([]);
    expect(await patch(text, { kind: 'text', content_text: 'y' })).toBe(200);
    expect(await q('SELECT 1 FROM quick_reply_media WHERE quick_reply_id=$1', [text])).toEqual([]);
  });

  it('gives text and button replies unchanged, and with the switch off no media reply is listed or made', async () => {
    const png = await file(A);
    const text = (await create({ title: 'Hours', kind: 'text', content_text: 'Open 9 to 5' })).body.quick_reply;
    const buttons = (await create({ title: 'Choose', kind: 'interactive', interactive_payload: { kind: 'buttons', body: 'Choose', buttons: [{ id: 'a', title: 'A' }] } })).body.quick_reply;
    const id = (await create(media(png.id))).body.quick_reply.id;
    const on = (await list()).quick_replies;
    vi.stubEnv('QUICK_REPLY_MEDIA_ENABLED', '');
    const off = await list();
    expect(off).toEqual({ quick_replies: [buttons, text] });
    expect(on.slice(1)).toEqual(off.quick_replies);
    expect(Object.keys(text).filter((key) => key.startsWith('media'))).toEqual([]);
    expect((await create(media(png.id, { content_text: 'As text?' }))).status).toBe(400);
    expect(await patch(text.id, media(png.id))).toBe(400);
    // Still there for when it is switched on again.
    vi.stubEnv('QUICK_REPLY_MEDIA_ENABLED', 'true');
    expect((await list()).quick_replies[0].id).toBe(id);
    expect((await DELETE(new Request('http://localhost', { method: 'DELETE' }), { params: Promise.resolve({ id }) })).status).toBe(200);
    expect(await q('SELECT 1 FROM quick_reply_media WHERE quick_reply_id=$1', [id])).toEqual([]);
  });
});
