// v3.3-d on PostgreSQL, with an in-memory object storage behind the real storage code: uploads (room in the plan, types, sizes, cut-off
// bodies), copies from the library, cleaning, and what the two tables allow each role and workspace.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const s3 = vi.hoisted(() => ({ objects: new Map<string, { body: Buffer; type: string }>(), parts: new Map<string, Buffer[]>(), partSizes: [] as number[], fail: '' }));
vi.mock('@aws-sdk/client-s3', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-s3')>();
  class S3Client {
    async send(command: { constructor: { name: string }; input: Record<string, never> }) {
      const name = command.constructor.name;
      const input = command.input as unknown as { Key: string; Body: Uint8Array; ContentType: string; UploadId: string; Delete: { Objects: { Key: string }[] } };
      if (s3.fail === name) throw new Error('storage is down');
      if (name === 'PutObjectCommand') s3.objects.set(input.Key, { body: Buffer.from(input.Body), type: input.ContentType });
      if (name === 'CreateMultipartUploadCommand') { s3.parts.set(input.Key, []); return { UploadId: input.ContentType }; }
      if (name === 'UploadPartCommand') { s3.partSizes.push(input.Body.byteLength); s3.parts.get(input.Key)!.push(Buffer.from(input.Body)); return { ETag: 'e' }; }
      if (name === 'CompleteMultipartUploadCommand') { s3.objects.set(input.Key, { body: Buffer.concat(s3.parts.get(input.Key)!), type: input.UploadId }); s3.parts.delete(input.Key); }
      if (name === 'AbortMultipartUploadCommand') s3.parts.delete(input.Key);
      if (name === 'DeleteObjectsCommand') for (const { Key } of input.Delete.Objects) s3.objects.delete(Key);
      if (name === 'GetObjectCommand') {
        const object = s3.objects.get(input.Key);
        if (!object) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return { Body: { transformToWebStream: () => new Blob([new Uint8Array(object.body)]).stream() }, ContentLength: object.body.byteLength };
      }
      return {};
    }
  }
  return { ...real, S3Client };
});

import { PlanLimitError } from '@/lib/billing/entitlements';
import { storageBytesUsed } from '@/lib/billing/limits';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { InstagramActor } from './connection';
import { copyLibraryFileToPost, encodePostPicture, feedShapeFits, POST_MEDIA_LIMITS, sniffVideo, storePostMedia, sweepPostMedia } from './post-media';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), adminA = randomUUID(), adminB = randomUUID();
const plan = `posts_${randomUUID().slice(0, 8)}`;
const PLAN_BYTES = 20_000_000;
const A: InstagramActor = { accountId: accountA, userId: adminA, role: 'admin' };
const B: InstagramActor = { accountId: accountB, userId: adminB, role: 'admin' };
let owner: pg.Client;
let igA = '', igB = '';

const stream = (chunks: Uint8Array[], end = true) => new ReadableStream<Uint8Array>({
  pull(controller) {
    const next = chunks.shift();
    if (next) controller.enqueue(next);
    else if (end) controller.close();
    else controller.error(new Error('the browser went away'));
  },
});
const mp4 = (bytes: number, brand = 'isom') => { const b = Buffer.alloc(bytes, 7); b.writeUInt32BE(24, 0); b.write(`ftyp${brand}`, 4, 'latin1'); return b; };
const upload = (contentType: string, body: Uint8Array, over: { declared?: number; chunk?: number; end?: boolean } = {}, actor = A) => {
  const size = over.chunk ?? body.byteLength;
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < body.byteLength; i += size) chunks.push(body.subarray(i, i + size));
  return storePostMedia(actor, { contentType, declaredBytes: over.declared ?? body.byteLength, body: stream(chunks, over.end) });
};
const picture = (width = 1200, height = 1000) => sharp({ create: { width, height, channels: 3, background: '#c02040' } });
const used = (actor = A) => withTenant(actor, (tx) => storageBytesUsed(tx, actor.accountId));
const count = async (table: string) => Number((await owner.query(`SELECT count(*) AS n FROM ${table} WHERE account_id=$1`, [accountA])).rows[0].n);
/** Nothing of a refused upload is left: no object, no open multipart upload, no row, no used room. */
const nothingLeft = async () => {
  expect([...s3.objects.keys()].filter((key) => key.includes('/instagram-posts/'))).toEqual([]);
  expect(s3.parts.size).toBe(0);
  expect(await count('instagram_scheduled_post_media')).toBe(0);
  expect(await used()).toBe(0);
};
const code = (promise: Promise<unknown>) => promise.then(() => 'stored', (error: { code?: string; name: string }) => error.code ?? error.name);
const app = <T>(actor: InstagramActor, run: (tx: TenantTransaction) => Promise<T>) => withTenant(actor, run);
const worker = <T>(run: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: accountA }, run, getWorkerPrisma());

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram post files on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const [name, value] of Object.entries({ S3_ENDPOINT: 'https://s3.example.test', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
      INSTAGRAM_ENABLED: 'true', IG_PUBLISHING_ENABLED: 'true' })) vi.stubEnv(name, value);
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Posts','{}',$2)`, [plan, JSON.stringify({ storage_bytes: PLAN_BYTES })]);
    for (const [account, user] of [[accountA, adminA], [accountB, adminB]]) {
      await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Post test','test-only-hash')", [user, `${user}@example.invalid`]);
      await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Posts',$2)", [account, user]);
      await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin')", [account, user]);
      await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [account, plan]);
    }
    const connect = async (account: string, ig: string) => (await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,access_token_enc,status)
      VALUES($1,$2,'enc','active') RETURNING id`, [account, ig])).rows[0].id as string;
    igA = await connect(accountA, String(Date.now()));
    igB = await connect(accountB, String(Date.now() + 1));
  });
  beforeEach(async () => {
    s3.objects.clear(); s3.parts.clear(); s3.partSizes = []; s3.fail = '';
    for (const table of ['instagram_scheduled_posts', 'instagram_scheduled_post_media', 'media_objects'])
      await owner.query(`DELETE FROM ${table} WHERE account_id = ANY($1)`, [[accountA, accountB]]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id = ANY($1)', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1)', [[adminA, adminB]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('upload', () => {
    it('stores a picture as an upright JPEG without its location, and counts the size it has now', async () => {
      const raw = await picture(2000, 1600).jpeg().withExif({ IFD0: { Make: 'Secret camera' }, IFD3: { GPSLatitude: '19/1 4/1 0/1', GPSLatitudeRef: 'N' } }).withMetadata({ orientation: 6 }).toBuffer();
      expect((await sharp(raw).metadata()).exif).toBeDefined();
      const media = await upload('image/jpeg', raw, { chunk: 1000 });
      // Turned a quarter (the camera's own note), then 1440 wide.
      expect(media).toMatchObject({ mediaKind: 'picture', contentType: 'image/jpeg', width: 1440, height: 1800 });
      const [[key, object]] = [...s3.objects];
      expect(key).toBe(`${accountA}/instagram-posts/account-${accountA}/posts/${media.id}`);
      expect(object.type).toBe('image/jpeg');
      const meta = await sharp(object.body).metadata();
      expect(meta).toMatchObject({ format: 'jpeg', width: 1440, height: 1800, space: 'srgb' });
      expect([meta.exif, meta.xmp, meta.iptc, meta.orientation]).toEqual([undefined, undefined, undefined, undefined]);
      expect(object.body.includes('Secret camera')).toBe(false);
      expect(await used()).toBe(object.body.byteLength);
      const { rows } = await owner.query('SELECT post_id, uploaded_by, byte_size FROM instagram_scheduled_post_media WHERE id=$1', [media.id]);
      expect(rows).toEqual([{ post_id: null, uploaded_by: adminA, byte_size: String(object.body.byteLength) }]);
    });

    it('streams a video in parts, with the type its bytes show', async () => {
      const body = mp4(19_000_000, 'qt  ');
      const media = await upload('video/mp4', body, { chunk: 65_536 });
      expect(media).toEqual({ id: media.id, mediaKind: 'video', contentType: 'video/quicktime', byteSize: body.byteLength, width: null, height: null });
      expect([...s3.objects.values()][0].body.equals(body)).toBe(true);
      expect(s3.partSizes.length).toBe(3);
      expect(Math.max(...s3.partSizes)).toBeLessThan(9 * 1024 * 1024);
      expect(await used()).toBe(body.byteLength);
      // The first bytes may come one by one.
      expect((await upload('video/quicktime', mp4(20), { chunk: 1 })).contentType).toBe('video/mp4');
    });

    it('refuses other types, by name and by content, and leaves nothing', async () => {
      const png = await picture().png().toBuffer();
      for (const type of ['image/gif', 'image/svg+xml', 'application/pdf', 'video/webm', 'text/html', '']) expect(await code(upload(type, png))).toBe('unsupported_type');
      expect(await code(upload('video/mp4', png))).toBe('type_mismatch');
      expect(await code(upload('image/jpeg', mp4(5000)))).toMatch(/^(unreadable|type_mismatch)$/);
      expect(await code(upload('image/png', await picture().gif().toBuffer()))).toBe('type_mismatch');
      expect(await code(upload('image/png', png.subarray(0, png.byteLength / 2)))).toBe('unreadable');
      expect(await code(upload('video/mp4', mp4(5000, 'heic')))).toBe('type_mismatch');
      expect(await code(upload('video/mp4', mp4(8)))).toBe('type_mismatch');
      expect(await code(upload('image/png', await picture(300, 300).png().toBuffer()))).toBe('too_small');
      await nothingLeft();
    });

    it('refuses a declared size over the limit before reading a byte', async () => {
      const body = stream([mp4(100)]);
      expect(await code(storePostMedia(A, { contentType: 'video/mp4', declaredBytes: POST_MEDIA_LIMITS.videoBytes + 1, body }))).toBe('too_large');
      expect(await code(storePostMedia(A, { contentType: 'image/png', declaredBytes: POST_MEDIA_LIMITS.pictureUploadBytes + 1, body }))).toBe('too_large');
      for (const declaredBytes of [0, -1, 1.5, NaN]) expect(await code(storePostMedia(A, { contentType: 'video/mp4', declaredBytes, body }))).toBe('size_mismatch');
      expect(body.locked).toBe(false);
      await nothingLeft();
    });

    it('stops at more bytes than declared, at fewer, and when the sender goes away, and leaves nothing', async () => {
      const body = mp4(10_000_000);
      expect(await code(upload('video/mp4', body, { chunk: 1_000_000, declared: 9_000_000 }))).toBe('size_mismatch');
      expect(s3.partSizes.length).toBe(1); // A part was already stored: the open upload is ended.
      await nothingLeft();
      expect(await code(upload('video/mp4', body, { chunk: 1_000_000, declared: 11_000_000 }))).toBe('size_mismatch');
      expect(await code(upload('video/mp4', body, { chunk: 1_000_000, declared: 11_000_000, end: false }))).toBe('Error');
      expect(await code(upload('image/png', Buffer.alloc(100), { declared: 50 }))).toBe('size_mismatch');
      await nothingLeft();
    });

    it('leaves the rest of a refused body to the route, unlocked and not cancelled', async () => {
      const chunks = [Buffer.alloc(1000, 1), Buffer.alloc(1000, 1), Buffer.alloc(1000, 1)];
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) { const next = chunks.shift(); if (next) controller.enqueue(next); else controller.close(); },
        cancel() { cancelled = true; },
      });
      expect(await code(storePostMedia(A, { contentType: 'video/mp4', declaredBytes: 3000, body }))).toBe('type_mismatch');
      expect([body.locked, cancelled]).toEqual([false, false]);
      expect((await body.getReader().read()).value?.byteLength).toBe(1000);
      await nothingLeft();
    });

    it('gives the room back when the storage fails, and keeps it for the cleaning when even the delete fails', async () => {
      for (const step of ['PutObjectCommand', 'UploadPartCommand', 'CompleteMultipartUploadCommand']) {
        s3.fail = step;
        expect(await code(step === 'PutObjectCommand' ? upload('image/png', await picture().png().toBuffer()) : upload('video/mp4', mp4(1000)))).toBe('Error');
        s3.fail = '';
        await nothingLeft();
      }
      s3.fail = 'DeleteObjectsCommand';
      expect(await code(upload('video/mp4', mp4(1000), { declared: 2000 }))).toBe('size_mismatch');
      expect(await used()).toBe(2000);
      s3.fail = '';
      expect(await sweepPostMedia(accountA)).toBe(0); // It could still be running.
      await owner.query("UPDATE media_objects SET created_at=now()-interval '25 hours' WHERE account_id=$1", [accountA]);
      expect(await sweepPostMedia(accountA)).toBe(1);
      await nothingLeft();
    });

    it('refuses a file the plan has no room for before reading it, and of two at once takes one', async () => {
      const body = stream([mp4(100)]);
      await expect(storePostMedia(A, { contentType: 'video/mp4', declaredBytes: PLAN_BYTES + 1, body })).rejects.toBeInstanceOf(PlanLimitError);
      expect(body.locked).toBe(false);
      await nothingLeft();
      const both = await Promise.allSettled([upload('video/mp4', mp4(11_000_000)), upload('video/mp4', mp4(11_000_000))]);
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await used()).toBe(11_000_000);
      expect(s3.objects.size).toBe(1);
    });

    it('is for admins of a workspace that may post, only while the switch is on', async () => {
      const png = await picture().png().toBuffer();
      for (const role of ['agent', 'viewer'] as const) expect(await code(upload('image/png', png, {}, { ...A, role }))).toBe('forbidden');
      expect(await code(copyLibraryFileToPost({ ...A, role: 'agent' }, randomUUID()))).toBe('forbidden');
      vi.stubEnv('IG_PUBLISHING_ENABLED', '');
      expect(await code(upload('image/png', png))).toBe('publishing_off');
      vi.stubEnv('IG_PUBLISHING_ENABLED', 'true');
      await owner.query("UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1", [accountA]);
      expect(await code(upload('image/png', png))).toBe('workspace_blocked');
      await owner.query("UPDATE account_subscriptions SET status='active' WHERE account_id=$1", [accountA]);
      await nothingLeft();
    });
  });

  it('copies a file of its own library, never one outside it or of another workspace', async () => {
    const png = await picture().png().toBuffer();
    const library = async (account: string, over: { in_library?: boolean; bucket?: string; deleted?: boolean } = {}) => {
      const path = `account-${account}/library/${randomUUID()}.png`;
      s3.objects.set(`${account}/chat-media/${path}`, { body: png, type: 'image/png' });
      return (await owner.query(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,in_library,deleted_at) VALUES($1,$2,$3,'image/png',$4,$5,$6) RETURNING id`,
        [account, over.bucket ?? 'chat-media', path, png.byteLength, over.in_library ?? true, over.deleted ? new Date() : null])).rows[0].id as string;
    };
    const mine = await library(accountA);
    const media = await copyLibraryFileToPost(A, mine);
    expect(media).toMatchObject({ mediaKind: 'picture', width: 1200 });
    expect([...s3.objects.keys()].filter((key) => key.includes('/instagram-posts/'))).toHaveLength(1);
    for (const other of [await library(accountB), await library(accountA, { in_library: false }), await library(accountA, { deleted: true }), randomUUID()])
      expect(await code(copyLibraryFileToPost(A, other))).toBe('not_found');
    s3.objects.clear();
    expect(await code(copyLibraryFileToPost(A, mine))).toBe('not_found');
  });

  describe('tables', () => {
    const newPost = async (status = 'draft', account = accountA, ig = igA, user = adminA) => (await owner.query(`INSERT INTO instagram_scheduled_posts(account_id,instagram_account_id,kind,caption,status,scheduled_at,created_by_user_id)
      VALUES($1,$2,'picture','Hi',$3,now(),$4) RETURNING id`, [account, ig, status, user])).rows[0].id as string;
    const status = async (id: string) => (await owner.query('SELECT status, version, publish_attempt, container_id FROM instagram_scheduled_posts WHERE id=$1', [id])).rows[0];

    it('deletes unused uploads after a day and the files of finished posts after 30, never those of an open post', async () => {
      const ids: Record<string, string> = {};
      for (const name of ['fresh', 'unused', 'published', 'recent', 'look', 'draft']) ids[name] = (await upload('video/mp4', mp4(100))).id;
      const age = (id: string, interval: string) => owner.query('UPDATE media_objects SET created_at=now()-$2::interval WHERE object_key LIKE $1', [`%${id}`, interval]);
      for (const name of ['unused', 'published', 'recent', 'look', 'draft']) {
        await age(ids[name], '60 days');
        await owner.query("UPDATE instagram_scheduled_post_media SET created_at=now()-interval '60 days' WHERE id=$1", [ids[name]]);
      }
      await owner.query('ALTER TABLE instagram_scheduled_posts DISABLE TRIGGER set_updated_at');
      try {
        for (const [name, state, days] of [['published', 'published', 31], ['recent', 'published', 29], ['look', 'needs_look', 31], ['draft', 'draft', 31]] as const) {
          const post = (await owner.query(`INSERT INTO instagram_scheduled_posts(account_id,instagram_account_id,kind,status,published_at,updated_at) VALUES($1,$2,'reel',$3,now(),now()-$4*interval '1 day') RETURNING id`,
            [accountA, igA, state, days])).rows[0].id;
          await owner.query('UPDATE instagram_scheduled_post_media SET post_id=$2, position=0 WHERE id=$1', [ids[name], post]);
        }
      } finally {
        await owner.query('ALTER TABLE instagram_scheduled_posts ENABLE TRIGGER set_updated_at');
      }
      s3.fail = 'DeleteObjectsCommand';
      await expect(sweepPostMedia(accountA)).rejects.toThrow();
      s3.fail = '';
      expect(await sweepPostMedia(accountA)).toBe(2);
      const left = (await owner.query('SELECT id FROM instagram_scheduled_post_media WHERE account_id=$1', [accountA])).rows.map((r) => r.id).sort();
      expect(left).toEqual([ids.fresh, ids.recent, ids.look, ids.draft].sort());
      expect([...s3.objects.keys()].map((key) => key.split('/').at(-1)).sort()).toEqual(left);
      expect(await used()).toBe(400);
    });

    it('lets an admin create and change, an agent only read, and nobody touch another workspace', async () => {
      const insert = (actor: InstagramActor, over: { ig?: string; status?: string; by?: string; account?: string } = {}) => app(actor, (tx) => tx.$executeRaw`
        INSERT INTO instagram_scheduled_posts(account_id, instagram_account_id, kind, status, scheduled_at, created_by_user_id)
        VALUES(${over.account ?? actor.accountId}::uuid, ${over.ig ?? igA}::uuid, 'picture', ${over.status ?? 'draft'}, now(), ${over.by ?? actor.userId}::uuid)`);
      expect(await insert(A)).toBe(1);
      await expect(insert({ ...A, role: 'agent' })).rejects.toThrow(/row-level security/);
      for (const over of [{ account: accountB }, { status: 'preparing' }, { status: 'needs_look' }, { by: adminB }]) await expect(insert(A, over)).rejects.toThrow(/row-level security/);
      await expect(insert(A, { ig: igB })).rejects.toThrow(/foreign key/);
      const id = await newPost();
      const change = (actor: InstagramActor) => app(actor, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_posts SET caption='New', version=version+1 WHERE id=${id}::uuid`);
      expect([await change(A), await change({ ...A, role: 'agent' }), await change(B)]).toEqual([1, 0, 0]);
      const read = (actor: InstagramActor) => app(actor, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM instagram_scheduled_posts WHERE id=${id}::uuid`);
      expect([(await read({ ...A, role: 'viewer' })).length, (await read(B)).length]).toEqual([1, 0]);
      for (const sql of ["SET container_id='1', container_created_at=now()", 'SET publish_attempt=1', "SET media_id='1'", "SET status='publishing'"])
        await expect(app(A, (tx) => tx.$executeRawUnsafe(`UPDATE instagram_scheduled_posts ${sql} WHERE id='${id}'`))).rejects.toThrow(/permission denied|instagram_post_status_transition/);
      await expect(app(A, (tx) => tx.$executeRaw`DELETE FROM instagram_scheduled_posts WHERE id=${id}::uuid`)).rejects.toThrow(/permission denied/);
    });

    it('keeps the files of a post in its workspace, and fixed once it is being published', async () => {
      const mine = await upload('video/mp4', mp4(100)), theirs = await upload('video/mp4', mp4(100), {}, B);
      const post = await newPost(), foreign = await newPost('draft', accountB, igB, adminB);
      const attach = (actor: InstagramActor, media: string, to: string) => app(actor, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_post_media SET post_id=${to}::uuid, position=0 WHERE id=${media}::uuid`);
      expect(await attach(A, theirs.id, post)).toBe(0);
      expect(await attach({ ...A, role: 'agent' }, mine.id, post)).toBe(0);
      await expect(attach(A, mine.id, foreign)).rejects.toThrow(/row-level security/);
      expect(await attach(A, mine.id, post)).toBe(1);
      const id = randomUUID();
      const forge = (key: string, by = adminA) => app(A, (tx) => tx.$executeRaw`INSERT INTO instagram_scheduled_post_media(id, account_id, uploaded_by, media_kind, object_key, content_type, byte_size)
        VALUES(${id}::uuid, ${accountA}::uuid, ${by}::uuid, 'video', ${key}, 'video/mp4', 1)`);
      for (const key of [`account-${accountB}/posts/${id}`, `account-${accountA}/posts/${theirs.id}`, `account-${accountA}/posts/../${id}`]) await expect(forge(key)).rejects.toThrow(/key_check/);
      await expect(forge(`account-${accountA}/posts/${id}`, adminB)).rejects.toThrow(/row-level security/);
      await owner.query("UPDATE instagram_scheduled_posts SET status='scheduled' WHERE id=$1", [post]);
      await owner.query("UPDATE instagram_scheduled_posts SET status='preparing', container_id='1', container_created_at=now() WHERE id=$1", [post]);
      await owner.query("UPDATE instagram_scheduled_posts SET status='publishing', publish_attempt=1, publish_started_at=now() WHERE id=$1", [post]);
      expect(await app(A, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_post_media SET post_id=NULL, position=NULL WHERE id=${mine.id}::uuid`)).toBe(0);
    });

    it('moves a post only the planned way, one number for each publish, and never keeps a container of old content', async () => {
      const id = await newPost('scheduled');
      const set = (sql: string) => worker((tx) => tx.$executeRawUnsafe(`UPDATE instagram_scheduled_posts SET ${sql} WHERE id='${id}'`));
      const go = "status='publishing', publish_started_at=now(), publish_attempt=publish_attempt+1";
      await expect(set(go)).rejects.toThrow(/instagram_post_status_transition/);
      await set("status='preparing', container_id='11', container_created_at=now()");
      await expect(set("status='publishing', publish_started_at=now()")).rejects.toThrow(/instagram_post_attempt/);
      await expect(set("caption='Other'")).rejects.toThrow(/instagram_post_version/);
      // A change while Meta prepares it: back to scheduled, and the old container is gone.
      expect(await app(A, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_posts SET caption='Other', status='scheduled', version=version+1 WHERE id=${id}::uuid`)).toBe(1);
      expect(await status(id)).toEqual({ status: 'scheduled', version: 2, publish_attempt: 0, container_id: null });
      await set("status='preparing', container_id='12', container_created_at=now()");
      await set(go);
      expect(await status(id)).toMatchObject({ status: 'publishing', publish_attempt: 1, container_id: '12' });
      for (const sql of ["status='scheduled'", "status='preparing'", "status='cancelled'", 'publish_attempt=2']) await expect(set(sql)).rejects.toThrow();
      await expect(set("caption='Late', version=version+1")).rejects.toThrow(/instagram_post_fixed/);
      expect(await app(A, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_posts SET status='cancelled' WHERE id=${id}::uuid`)).toBe(0);
      await set("status='needs_look', reason_code='unclear'");
      await expect(set(go)).rejects.toThrow(/instagram_post_status_transition/);
      await set("status='scheduled', scheduled_at=now(), version=version+1");
      expect(await status(id)).toEqual({ status: 'scheduled', version: 3, publish_attempt: 1, container_id: null });
      await set("status='preparing', container_id='13', container_created_at=now()");
      await set(go);
      expect((await status(id)).publish_attempt).toBe(2);
      await set("status='published', published_at=now(), media_id='77'");
      for (const next of ['scheduled', 'failed', 'needs_look', 'publishing']) await expect(set(`status='${next}'`)).rejects.toThrow();
    });

    it('names a workspace as due from 15 minutes before a post to the end of its publishing', async () => {
      const due = async () => (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM crm_due_instagram_post_accounts()`).some((row) => row.account_id === accountA);
      const id = await newPost('scheduled');
      const at = (minutes: number) => owner.query("UPDATE instagram_scheduled_posts SET scheduled_at=now()+$2*interval '1 minute', version=version+1 WHERE id=$1", [id, minutes]);
      await at(20);
      expect(await due()).toBe(false);
      await at(14);
      expect(await due()).toBe(true);
      await owner.query("UPDATE instagram_scheduled_posts SET status='cancelled' WHERE id=$1", [id]);
      expect(await due()).toBe(false);
      await expect(app(A, (tx) => tx.$queryRaw`SELECT * FROM crm_due_instagram_post_accounts()`)).rejects.toThrow(/permission denied/);
    });
  });
});

describe('pictures and videos', () => {
  it('knows the shapes and first bytes Instagram takes', async () => {
    expect([[1080, 1350], [1440, 1801], [1080, 1080], [1910, 1000], [1440, 754]].every(([w, h]) => feedShapeFits(w, h))).toBe(true);
    expect([[1080, 1920], [1080, 1400], [2000, 1000]].some(([w, h]) => feedShapeFits(w, h))).toBe(false);
    expect([sniffVideo(mp4(12)), sniffVideo(mp4(12, 'qt  ')), sniffVideo(mp4(12, 'avif')), sniffVideo(mp4(11)), sniffVideo(Buffer.from('<html>hello</html>'))])
      .toEqual(['video/mp4', 'video/quicktime', null, null, null]);
    // See-through parts become white, small pictures keep their size.
    const png = await sharp({ create: { width: 400, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const { bytes, width } = await encodePostPicture(png);
    expect(width).toBe(400);
    expect([...(await sharp(bytes).raw().toBuffer()).subarray(0, 3)]).toEqual([255, 255, 255]);
  });
});
