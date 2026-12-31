// v3.2-e: files through the public API on a real PostgreSQL with the constrained roles. The object store is a map behind the
// real S3 client and fetch answers for Meta, so nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE as removeFile } from '@/app/api/v1/media/[id]/route';
import { POST as upload } from '@/app/api/v1/media/route';
import { GET as download } from '@/app/api/v1/messages/[id]/media/route';
import { POST as sendMessage } from '@/app/api/v1/messages/route';
import { generateApiKey } from '@/lib/api-keys/keys';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { mediaObjectUrl } from '@/lib/storage/client';
import { API_MEDIA, sweepUnfinishedUploads } from './media';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';

const databases = fixtureDatabaseUrls();
const STORE = 'store.example.invalid', TOKEN = 'p15-dummy-token-a';
const PDF = (text = 'x') => new TextEncoder().encode(`%PDF-1.7 ${text}`);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let serial = Number(String(Date.now()).slice(-7)) * 10;
const newPhone = () => `91981${String(serial++).slice(-8).padStart(8, '0')}`.slice(0, 13);

const objects = new Map<string, Uint8Array>();
/** Runs around the next store of an object. */
let put: (save: () => void, signal?: AbortSignal) => unknown = (save) => save();
/** Storage that refuses to delete. */
let undeletable = false;
const calls: { url: string; body: string }[] = [];
/** What Meta answers for a media id and for the file behind it. */
let meta: (url: string) => Response = () => new Response(null, { status: 500 });

describe.skipIf(!databases)('[TEN-01] files through the public API (v3.2-e)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const logged: string[] = [];

  /** A key of its own per use: a key may move thirty files a minute. */
  const newKey = async (t: TenantFixture, scopes = ['media:read', 'media:write', 'messages:send']) => {
    const key = generateApiKey();
    await q('INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,$3,$4,$5,$6)',
      [t.accountId, t.users.owner.userId, 'v3.2-e', key.prefix, key.hash, scopes]);
    return key.plaintext;
  };
  const post = (key: string, bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}, name = 'invoice.pdf', type = '') => {
    const body = new FormData();
    body.set('file', new File([bytes], name, { type }));
    return upload(new Request('https://crm.tenancy.test/api/v1/media', { method: 'POST', headers: { authorization: `Bearer ${key}`, ...headers }, body }));
  };
  const answer = async (response: Response) => { const body = await response.json(); return `${response.status} ${body.error?.code ?? body.data.id}`; };
  const stored = async (key: string, bytes = PDF(), headers: Record<string, string> = {}, name?: string) => {
    const response = await post(key, bytes, headers, name);
    expect(response.status).toBe(201);
    return (await response.json()).data as { id: string; content_type: string; size: number };
  };
  const get = (key: string, id: string) => download(apiKeyRequest(key, 'GET', `/api/v1/messages/${id}/media`), params(id));
  const remove = (key: string, id: string) => removeFile(apiKeyRequest(key, 'DELETE', `/api/v1/media/${id}`), params(id));
  const send = (key: string, body: Record<string, unknown>) => sendMessage(apiKeyRequest(key, 'POST', '/api/v1/messages', body));
  const apiRows = (t = a) => q<{ id: string; object_key: string; byte_size: string }>("SELECT id::text AS id, object_key, byte_size FROM media_objects WHERE account_id=$1 AND object_key LIKE '%/api/%'", [t.accountId]);
  const object = async (t: TenantFixture, path: string, more: Record<string, unknown> = {}) => (await q<{ id: string }>(`INSERT INTO media_objects(account_id,object_key,bucket,content_type,byte_size,in_library,original_name,deleted_at,created_at,uploaded_by)
    VALUES($1,$2,$3,$8,9,$4,$5,$6,COALESCE($7,now()),$9) RETURNING id::text AS id`,
  [t.accountId, `account-${t.accountId}/${path}`, more.bucket ?? 'chat-media', more.library ?? false, more.name ?? null, more.deleted ?? null, more.at ?? null, more.type ?? 'application/pdf', more.by ?? null]))[0].id;
  /** A contact with an open window and one message. */
  const chat = async (t: TenantFixture, message: Record<string, unknown> = {}) => {
    const phone = newPhone();
    const [contact] = await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [t.accountId, t.users.owner.userId, phone, 'File']);
    const [conversation] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [t.accountId, t.users.owner.userId, contact.id, t.whatsappConfigId]);
    const [row] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,media_type,deleted_by_customer_at,deleted_in_phone_app_at)
      VALUES($1,$2,CASE WHEN $8::timestamptz IS NULL THEN 'customer' ELSE 'agent' END,$3,$4,$5,$6,$7,$8) RETURNING id::text AS id`, [t.accountId, conversation.id, message.type ?? 'document', message.text ?? null, message.url ?? null, message.mime ?? null, message.deleted ?? null, message.revoked ?? null]);
    return { phone, contactId: contact.id, messageId: row.id };
  };
  /** A file a customer sent, stored here. */
  const received = async (t: TenantFixture, bytes = PDF('from a customer')) => {
    const path = `inbound/${randomUUID()}.pdf`, id = await object(t, path);
    objects.set(`${t.accountId}/chat-media/account-${t.accountId}/${path}`, bytes);
    return { id, url: mediaObjectUrl('chat-media', `account-${t.accountId}/${path}`) };
  };

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'media' })); }, 60_000);
  beforeEach(() => {
    for (const [name, value] of Object.entries({ API_V1_EXTRAS_ENABLED: 'true', S3_ENDPOINT: `https://${STORE}`, S3_BUCKET: 'bucket-name', S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test', S3_FORCE_PATH_STYLE: 'true' })) vi.stubEnv(name, value);
    objects.clear();
    calls.length = logged.length = 0;
    put = (save) => save();
    undeletable = false;
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
      if (command instanceof PutObjectCommand) {
        const { Key, Body, IfNoneMatch } = command.input;
        if (IfNoneMatch && objects.has(Key!)) throw Object.assign(new Error(`taken at ${STORE}`), { name: 'PreconditionFailed' });
        await put(() => { objects.set(Key!, Body as Uint8Array); }, options?.abortSignal);
      } else if (command instanceof GetObjectCommand) {
        const bytes = objects.get(command.input.Key!);
        if (!bytes) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return { Body: { transformToWebStream: () => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream() }, ContentLength: bytes.byteLength };
      } else if (command instanceof DeleteObjectsCommand && undeletable) throw Object.assign(new Error(`connect ECONNREFUSED ${STORE}`), { name: 'NetworkingError' });
      else if (command instanceof DeleteObjectsCommand) command.input.Delete!.Objects!.forEach((o) => objects.delete(o.Key!));
      else throw new Error('unexpected storage call');
      return {};
    }) as never);
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      return init?.method === 'POST' ? Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] }) : meta(String(url));
    });
    for (const level of ['error', 'warn', 'info', 'log'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map((x) => (x instanceof Error ? `${x.stack}` : JSON.stringify(x))).join(' ')); });
  });
  afterEach(async () => {
    // Never a storage address, a provider token or an object name in a log.
    for (const secret of [STORE, 'bucket-name', TOKEN, '/api/media/object', `account-${a.accountId}/`]) expect(logged.join('\n')).not.toContain(secret);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await q('DELETE FROM media_objects WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    await q('DELETE FROM account_entitlement_overrides WHERE account_id = $1', [a.accountId]);
  });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('answers 401 without a key, 403 without the scope, 404 for another workspace and 404 while switched off', async () => {
    const file = await received(a), { messageId } = await chat(a, { url: file.url });
    const both = async (key: string) => [(await post(key, PDF())).status, (await get(key, messageId)).status];
    expect(await both(generateApiKey().plaintext)).toEqual([401, 401]);
    expect(await both(await newKey(a, ['media:read', 'messages:read']))).toEqual([403, 200]);
    expect(await both(await newKey(a, ['media:write', 'messages:send']))).toEqual([201, 403]);
    expect(await both(await newKey(b))).toEqual([201, 404]);
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'false');
    expect(await both(await newKey(a))).toEqual([404, 404]);
  });

  it('uploads a file, sends it by its id and gives the same file back', async () => {
    const key = await newKey(a), { phone } = await chat(a);
    const media = await stored(key, PDF('hello'), {}, 'Bill 7.pdf');
    expect(media).toEqual({ id: expect.any(String), content_type: 'application/pdf', size: 14 });
    const sent = await send(key, { to: `+${phone}`, type: 'document', media_id: media.id, text: 'Your bill' });
    expect(sent.status).toBe(201);
    const { document } = JSON.parse(calls[0].body);
    expect(document).toMatchObject({ caption: 'Your bill', filename: 'Bill 7.pdf' });
    expect(new URL(document.link)).toMatchObject({ host: STORE, pathname: `/bucket-name/${[...objects.keys()][0]}` });
    const answered = await sent.json();
    expect(JSON.stringify(answered)).not.toContain('media/object');
    const file = await get(key, answered.data.message_id);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('application/pdf');
    expect(file.headers.get('content-disposition')).toMatch(/^attachment; filename="whatsapp-document-\d{8}-\d{6}\.pdf"/);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PDF('hello'));
    await send(key, { to: `+${phone}`, type: 'document', media_id: media.id, filename: 'mine.pdf' });
    expect(JSON.parse(calls[1].body).document.filename).toBe('mine.pdf');
  });

  it('takes only an uploaded or library file as media_id, and makes no contact when it refuses', async () => {
    const key = await newKey(a), to = `+${newPhone()}`, mine = (await stored(key)).id, theirs = (await stored(await newKey(b))).id;
    const refused = [theirs, (await received(a)).id, await object(a, `webchat/${randomUUID()}/x.pdf`, { name: 'x.pdf' }), await object(a, 'invoice-7.pdf', { name: 'x.pdf' }),
      await object(a, 'x.pdf', { bucket: 'flow-media', name: 'x.pdf' }), await object(a, 'library/gone.pdf', { library: true, deleted: new Date() }), await object(a, 'library/hidden.pdf', { name: 'x.pdf' }),
      await object(a, `api/${randomUUID()}`), await object(b, 'library/b.pdf', { library: true }), randomUUID(), 'x', ''];
    for (const media_id of refused) expect(await answer(await send(key, { to, type: 'document', media_id })), media_id).toBe('404 not_found');
    for (const wrong of [{ media_id: 7 }, { media_id: mine, media_url: 'https://example.com/a.pdf' }, { media_id: mine, type: 'image' }, { media_id: mine, type: 'text', text: 'hi' }])
      expect(await answer(await send(key, { to, type: 'document', ...wrong }))).toBe('400 bad_request');
    // Stored, but WhatsApp takes these only as a document.
    for (const [type, mime] of [['image', 'image/webp'], ['video', 'video/webm'], ['audio', 'audio/wav']]) {
      const refusal = await send(key, { to, type, media_id: await object(a, `library/${randomUUID()}`, { library: true, name: 'x', type: mime }) });
      expect(refusal.status, mime).toBe(400);
      expect((await refusal.json()).error.message).toContain('Send it as a document');
    }
    expect(await q('SELECT 1 FROM contacts WHERE account_id=$1 AND phone LIKE $2', [a.accountId, `%${to.slice(1)}`])).toEqual([]);
    expect(calls).toEqual([]);
    const library = await object(a, 'library/price-list.pdf', { library: true, name: 'Prices.pdf' });
    expect((await send(key, { to: `+${(await chat(a)).phone}`, type: 'document', media_id: library })).status).toBe(201);
  });

  it('reads the type from the bytes and refuses a body over the limit', async () => {
    const key = await newKey(a);
    const text = (value: string) => new TextEncoder().encode(value);
    expect(await answer(await post(key, text('<html><script>alert(1)</script>'), {}, 'a.png', 'image/png'))).toBe('415 type_mismatch');
    expect(await answer(await post(key, text('<svg onload="x"/>'), {}, 'a.svg', 'image/svg+xml'))).toBe('415 unsupported_type');
    expect(await answer(await post(key, new Uint8Array(17 * 1024 * 1024 + 1)))).toBe('413 too_large');
    const big = new Uint8Array(5 * 1024 * 1024 + 1); big.set(PNG);
    expect(await answer(await post(key, big, {}, 'a.png'))).toBe('413 too_large');
    expect([await apiRows(), objects.size]).toEqual([[], 0]);
  });

  it('stores one file per Idempotency-Key, also when two calls come at once', async () => {
    const key = await newKey(a), again = { 'idempotency-key': 'order-7' };
    const first = await stored(key, PDF(), again);
    expect(await stored(key, PDF(), again)).toEqual(first);
    expect(await answer(await post(key, PDF('longer'), again))).toBe('409 idempotency_mismatch');
    // As long and of the same type, but another file.
    expect(await answer(await post(key, PDF('y'), again))).toBe('409 idempotency_mismatch');
    expect(await answer(await post(key, new Uint8Array([...PNG, 0]), again, 'a.png'))).toBe('409 idempotency_mismatch');
    expect(await answer(await post(key, PDF(), { 'idempotency-key': 'a b' }))).toBe('400 bad_request');
    // Another key with the same header is another upload.
    expect((await stored(await newKey(a), PDF(), again)).id).not.toBe(first.id);
    expect(await apiRows()).toHaveLength(2);

    const twice = { 'idempotency-key': 'at-once' };
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    put = async (save) => { await gate; save(); };
    const running = post(key, PDF(), twice);
    await vi.waitFor(async () => expect(await apiRows()).toHaveLength(3));
    expect(await answer(await post(key, PDF(), twice))).toBe('409 upload_in_progress');
    open();
    const done = await answer(await running);
    expect(done).toMatch(/^201 /);
    expect(await answer(await post(key, PDF(), twice))).toBe(done);
    const same = { 'idempotency-key': 'race' };
    const race = await Promise.all([1, 2, 3].map(async () => answer(await post(key, PDF(), same))));
    const ids = new Set(race.filter((r) => r.startsWith('201 ')));
    expect(ids.size).toBe(1);
    expect(race.filter((r) => !ids.has(r)).every((r) => r === '409 upload_in_progress')).toBe(true);
    expect([(await apiRows()).length, objects.size]).toEqual([4, 4]);
  });

  it("keeps to the plan's storage and counts a repeat once", async () => {
    const key = await newKey(a), again = { 'idempotency-key': 'k' };
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{}','{"storage_bytes":25}','test','ops@bodhinox.test')`, [a.accountId]);
    const first = await stored(key, PDF(), again); // 10 bytes
    await stored(key, PDF(), again);
    await stored(key);
    expect(await answer(await post(key, PDF()))).toBe('402 plan_limit');
    expect(await stored(key, PDF(), again)).toEqual(first);
    expect((await apiRows()).reduce((sum, row) => sum + Number(row.byte_size), 0)).toBe(20);
    expect(objects.size).toBe(2);
  });

  it('leaves nothing counted after a failed upload, and the same Idempotency-Key works again', async () => {
    const key = await newKey(a), again = { 'idempotency-key': 'k' };
    const down = () => { throw Object.assign(new Error(`connect ECONNREFUSED ${STORE}`), { name: 'NetworkingError' }); };
    for (const headers of [{}, again] as Record<string, string>[]) for (const lost of [false, true]) {
      // Lost: the object is stored, but its answer never arrives.
      put = (save) => { if (lost) save(); down(); };
      const failed = await post(key, PDF(), headers);
      expect(failed.status).toBe(503);
      expect(await failed.text()).not.toContain(STORE);
      expect([await apiRows(), objects.size]).toEqual([[], 0]);
    }
    put = (save) => save();
    await stored(key, PDF(), again);
    expect(await apiRows()).toHaveLength(1);

    // A process that stopped in the middle: its row holds the key for ten minutes, then the next call takes over.
    const [row] = await apiRows();
    const stop = (minutes: number) => q("UPDATE media_objects SET original_name=NULL, created_at=now() - make_interval(mins => $2::int) WHERE id=$1", [row.id, minutes]);
    await stop(5);
    expect(await answer(await post(key, PDF('new'), again))).toBe('409 upload_in_progress');
    await stop(11);
    expect((await stored(key, PDF('new'), again)).size).toBe(12);
    expect(await apiRows()).toMatchObject([{ byte_size: '12' }]);
  });

  it('ends a store that hangs, long before a repeat may take its place', async () => {
    const key = await newKey(a), again = { 'idempotency-key': 'hangs' }, late = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === API_MEDIA.storeMs ? late.signal : new AbortController().signal));
    put = (_save, signal) => new Promise((_, reject) => { signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
    const hanging = post(key, PDF(), again);
    await vi.waitFor(async () => expect(await apiRows()).toHaveLength(1));
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(API_MEDIA.storeMs));
    expect(API_MEDIA.storeMs).toBeLessThanOrEqual(5 * 60_000);
    expect(await answer(await post(key, PDF(), again))).toBe('409 upload_in_progress');
    late.abort();
    expect(await answer(await hanging)).toBe('503 unavailable');
    expect([await apiRows(), objects.size]).toEqual([[], 0]);
    timeout.mockRestore();
    put = (save) => save();
    const { id } = await stored(key, PDF(), again);
    expect(await apiRows()).toMatchObject([{ id }]);
  });

  it('deletes an uploaded file that nothing uses, and no other file', async () => {
    const key = await newKey(a), { phone } = await chat(a), again = { 'idempotency-key': 'bill' };
    const file = await stored(key, PDF(), again), used = await stored(key, PDF('used'));
    expect((await remove(generateApiKey().plaintext, file.id)).status).toBe(401);
    expect((await remove(await newKey(a, ['media:read', 'messages:send']), file.id)).status).toBe(403);
    const others = [(await received(a)).id, await object(a, 'library/x.pdf', { library: true, name: 'x.pdf' }), await object(a, `webchat/${randomUUID()}/x.pdf`, { name: 'x.pdf' }),
      await object(a, `api/${randomUUID()}`), (await stored(await newKey(b))).id, randomUUID(), 'x'];
    const before = await q('SELECT * FROM media_objects WHERE account_id = ANY($1::uuid[]) ORDER BY id', [[a.accountId, b.accountId]]), kept = objects.size;
    for (const id of others) expect(await answer(await remove(key, id)), id).toBe('404 not_found');
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'false');
    expect((await remove(key, file.id)).status).toBe(404);
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'true');
    const sent = await (await send(key, { to: `+${phone}`, type: 'document', media_id: used.id })).json();
    expect(await answer(await remove(key, used.id))).toBe('409 media_in_use');
    expect(await q('SELECT * FROM media_objects WHERE account_id = ANY($1::uuid[]) ORDER BY id', [[a.accountId, b.accountId]])).toEqual(before);
    expect(objects.size).toBe(kept);

    // Another key of the workspace may.
    expect(await (await remove(await newKey(a), file.id)).json()).toEqual({ data: { id: file.id, deleted: true } });
    expect(objects.size).toBe(kept - 1);
    expect(await answer(await remove(key, file.id))).toBe('404 not_found');
    expect(await answer(await send(key, { to: `+${phone}`, type: 'document', media_id: file.id }))).toBe('404 not_found');
    expect((await stored(key, PDF(), again)).id).not.toBe(file.id);
    await q("UPDATE messages SET created_at=now() - interval '31 days' WHERE id=$1", [sent.data.message_id]);
    expect((await remove(key, used.id)).status).toBe(200);
  });

  it('a deleted file whose object storage kept is gone for callers and goes later, or with the next upload of its key', async () => {
    const key = await newKey(a), again = { 'idempotency-key': 'k' }, first = await stored(key, PDF(), again), second = await stored(key);
    undeletable = true;
    for (const { id } of [first, second]) expect((await remove(key, id)).status).toBe(200);
    expect(await answer(await remove(key, first.id))).toBe('404 not_found');
    await expect(sweepUnfinishedUploads(a.accountId)).rejects.toThrow();
    expect([(await apiRows()).length, objects.size]).toEqual([2, 2]);
    undeletable = false;
    const next = await stored(key, PDF(), again);
    expect(next.id).not.toBe(first.id);
    expect(await sweepUnfinishedUploads(a.accountId)).toBe(1);
    expect([(await apiRows()).map((row) => row.id), objects.size]).toEqual([[next.id], 1]);
  });

  it('the sweep removes uploads that did not finish within a day, and nothing else', async () => {
    const hours = (n: number) => new Date(Date.now() - n * 3_600_000), hex = randomUUID().replace(/-/g, '').repeat(3).slice(0, 80);
    const place = async (t: TenantFixture, path: string, more: Record<string, unknown> = {}) => {
      objects.set(`${t.accountId}/${more.bucket ?? 'chat-media'}/account-${t.accountId}/${path}`, PDF());
      return object(t, path, more);
    };
    const at = hours(25), stopped = [await place(a, `api/${randomUUID()}`, { at }), await place(a, `api/${hex}`, { at }),
      // The first and the last name there can be.
      await place(a, `api/${'0'.repeat(80)}`, { at }), await place(a, `api/${'f'.repeat(80)}`, { at })];
    await place(a, `api/${randomUUID()}`, { at: hours(23) });
    await place(a, `api/${randomUUID()}`, { at, name: 'finished.pdf' });
    await place(a, `api/${randomUUID()}`, { at, library: true });
    await place(a, `api/${randomUUID()}`, { at, by: a.users.owner.userId });
    await place(a, `api/${randomUUID()}`, { at, bucket: 'flow-media' });
    for (const path of ['api/notes.pdf', `api/x/${randomUUID()}`, `apix/${randomUUID()}`, `inbound/${randomUUID()}`, `uploads/${randomUUID()}`, `library/${randomUUID()}`, `uploads/api/${randomUUID()}`]) await place(a, path, { at });
    await place(b, `api/${randomUUID()}`, { at });
    const rows = async () => (await q<{ id: string }>('SELECT id::text AS id FROM media_objects WHERE account_id = ANY($1::uuid[]) ORDER BY id', [[a.accountId, b.accountId]])).map((row) => row.id);
    const before = await rows(), kept = objects.size;
    expect(await sweepUnfinishedUploads(a.accountId)).toBe(4);
    expect(await rows()).toEqual(before.filter((id) => !stopped.includes(id)));
    expect(objects.size).toBe(kept - 4);
    expect(await sweepUnfinishedUploads(a.accountId)).toBe(0);
  });

  it("gives no file for a deleted message, one without a file, a removed file or an erased contact's", async () => {
    const key = await newKey(a), file = await received(a), at = new Date();
    const messages = [await chat(a, { url: file.url, deleted: at }), await chat(a, { url: file.url, revoked: at }), await chat(a, { type: 'text', text: 'hi' }),
      await chat(a, { url: 'https://example.com/a.pdf' }), await chat(a, { url: mediaObjectUrl('chat-media', `account-${b.accountId}/inbound/x.pdf`) }), await chat(a, { url: mediaObjectUrl('chat-media', `account-${a.accountId}/inbound/none.pdf`) })];
    for (const [n, { messageId }] of messages.entries()) expect(await answer(await get(key, messageId)), `${n}`).toBe('404 not_found');
    for (const id of [randomUUID(), 'x']) expect(await answer(await get(key, id))).toBe('404 not_found');
    expect(calls).toEqual([]);
    const erased = await chat(a, { url: file.url });
    expect((await get(key, erased.messageId)).status).toBe(200);
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((async () => ({})) as never);
    await runContactErasure(a.accountId, { contactId: erased.contactId });
    expect(await answer(await get(key, erased.messageId))).toBe('404 not_found');
  });

  it("reads a file from Meta with the workspace's token, and says when Meta no longer has it", async () => {
    const key = await newKey(a), { messageId } = await chat(a, { url: '/api/whatsapp/media/123456', mime: 'text/html', text: 'page.html' });
    const cdn = 'https://lookaside.fbsbx.com/wa?mid=1';
    meta = (url) => (url === cdn ? new Response('<script>') : Response.json({ url: cdn, mime_type: 'text/html' }));
    const page = await get(key, messageId);
    expect([page.status, await page.text()]).toEqual([200, '<script>']);
    expect(page.headers.get('content-type')).toBe('application/octet-stream');
    expect(page.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(JSON.stringify([...page.headers])).not.toMatch(/fbsbx|p15-dummy/);
    const cases: [(url: string) => Response, string][] = [
      [() => Response.json({ error: { message: `gone ${TOKEN}`, code: 100, error_subcode: 33 } }, { status: 400 }), '410 media_expired'],
      [(url) => (url === cdn ? new Response(null, { status: 404 }) : Response.json({ url: cdn })), '410 media_expired'],
      [(url) => (url === cdn ? new Response('x', { headers: { 'content-length': String(16 * 1024 * 1024 + 1) } }) : Response.json({ url: cdn })), '413 too_large'],
      [() => new Response(null, { status: 503 }), '503 unavailable'],
      [() => Response.json({ url: 'https://169.254.169.254/latest' }), '404 not_found'],
    ];
    for (const [reply, expected] of cases) { meta = reply; expect(await answer(await get(key, messageId))).toBe(expected); }
    // Only the outage is logged, by its code.
    expect(logged.filter((line) => line.includes('file not read'))).toEqual(['"[api/v1/media] file not read" {"code":"unavailable"}']);
    expect(calls.some((call) => call.url.includes('169.254'))).toBe(false);
  });

  it('refuses the thirty-first upload, download and delete in a minute, each counted apart', async () => {
    const key = await newKey(a);
    for (let n = 0; n < 30; n++) expect((await post(key, new Uint8Array(0))).status).toBe(400);
    const limited = await post(key, PDF());
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    for (let n = 0; n < 30; n++) expect((await get(key, 'x')).status).toBe(404);
    expect((await get(key, 'x')).status).toBe(429);
    for (let n = 0; n < 30; n++) expect((await remove(key, 'x')).status).toBe(404);
    expect((await remove(key, 'x')).status).toBe(429);
  });

  it('deletes two files at once per workspace and takes the next one after', async () => {
    const key = await newKey(a), files = [await stored(key), await stored(key), await stored(key)].map((file) => file.id);
    const holder = await fixtureOwnerPool().connect();
    try {
      // The search for what uses a file waits for the templates.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE message_templates IN ACCESS EXCLUSIVE MODE');
      const running = files.slice(0, 2).map((id) => remove(key, id));
      await vi.waitFor(async () => expect((await q("SELECT 1 FROM pg_locks WHERE NOT granted AND relation='message_templates'::regclass")).length).toBe(2), { timeout: 8_000, interval: 50 });
      const third = await remove(await newKey(a), files[2]);
      expect(third.headers.get('Retry-After')).toBe('5');
      expect(await answer(third)).toBe('429 too_many_at_once');
      await holder.query('ROLLBACK');
      expect((await Promise.all(running)).map((response) => response.status)).toEqual([200, 200]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await remove(key, files[2])).status).toBe(200);
  });

  it('moves three files at once per key and takes the next one when a caller hangs up', async () => {
    const key = await newKey(a), hangUps: (() => void)[] = [];
    const { messageId } = await chat(a, { url: (await received(a, new Uint8Array(200_000))).url });
    const reading = await get(key, messageId);
    expect(reading.status).toBe(200);
    // Both uploads hold their place once their body is read; a call before that could take one of the places itself.
    let reads = 0;
    const waiting = [1, 2].map(() => upload(new Request('https://crm.tenancy.test/api/v1/media', { method: 'POST', duplex: 'half', headers: { authorization: `Bearer ${key}`, 'content-type': 'multipart/form-data; boundary=x' },
      body: new ReadableStream({ start: (c) => { hangUps.push(() => c.error(new Error('aborted'))); }, pull: () => { reads += 1; } }, { highWaterMark: 0 }) } as RequestInit)));
    await vi.waitFor(() => expect(reads).toBe(2), { timeout: 10_000 });
    expect(await answer(await post(key, PDF()))).toBe('429 too_many_transfers');
    expect(await answer(await get(key, messageId))).toBe('429 too_many_transfers');
    // Another key is not held up.
    await stored(await newKey(a));
    await reading.body!.cancel();
    await stored(key);
    hangUps.forEach((hangUp) => hangUp());
    expect((await Promise.all(waiting)).map((r) => r.status)).toEqual([500, 500]);
    const all = await Promise.all([1, 2, 3].map(() => post(key, PDF())));
    expect(all.map((r) => r.status)).toEqual([201, 201, 201]);
  });
});
