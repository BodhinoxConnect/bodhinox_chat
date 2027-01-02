// Backlog 61 on PostgreSQL: written ads are paid and kept once, belong to one workspace, and a product's photo is only ever its own.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ objects: new Map<string, Buffer>(), uploads: [] as [string, string, number][] }));
vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-s3')>()),
  S3Client: class {
    async send({ input }: { input: { Key: string } }) {
      const body = h.objects.get(input.Key);
      if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      return { Body: { transformToByteArray: async () => new Uint8Array(body) } };
    }
  },
}));
vi.mock('./create', async (original) => ({
  ...(await original<typeof import('./create')>()),
  uploadImageForAd: vi.fn(async (actor: { accountId: string }, adAccountId: string, bytes: Buffer) => { h.uploads.push([actor.accountId, adAccountId, bytes[0]]); return { hash: 'abc', url: null }; }),
}));

import sharp from 'sharp';
import type { ExportSink } from '@/lib/account/export';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { buildWorkspaceExport } from '@/lib/jobs/workspace-export';
import { storageKey } from '@/lib/storage/policy';
import { MetaAdsError, type MetaAdsActor } from './connection';
import { getAdManageView } from './manage';
import { addProductPhoto, claimWritten, deleteWritten, dropClaim, finishWritten, listWritten, MAX_WRITTEN, openWritten, parseWrittenInput } from './written';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), adminA = randomUUID(), adminB = randomUUID();
const A: MetaAdsActor = { accountId: accountA, userId: adminA, role: 'admin' };
const B: MetaAdsActor = { accountId: accountB, userId: adminB, role: 'admin' };
const TEXTS = [{ primaryText: 'Fresh lamps', headline: 'Lamps', description: null }];
let owner: pg.Client;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
const failure = async (promise: Promise<unknown>) => promise.then(() => 'resolved', (e) => (e instanceof MetaAdsError ? e.code : e));
const input = (over: Record<string, unknown> = {}) => parseWrittenInput({ requestId: randomUUID(), about: 'Lamps', people: 'homes', linkUrl: 'https://shop.test/a', shape: 'tall', ...over }, 'website')!;
async function keep(actor = A, over: Record<string, unknown> = {}) {
  const request = input(over);
  expect(await claimWritten(actor, request)).toBe('claimed');
  return (await finishWritten(actor, request, request.about, TEXTS))!;
}
async function product(account: string, photos: { key?: string; bytes?: Buffer; type?: string; url?: string; deleted?: boolean }[]): Promise<string> {
  const [{ id }] = await q("INSERT INTO shop_products(account_id,name) VALUES($1,'Lamp') RETURNING id::text AS id", [account]);
  for (const [position, photo] of photos.entries()) {
    let media: string | null = null;
    if (photo.key) {
      const path = `account-${account}/${photo.key}`;
      [{ id: media }] = await q(`INSERT INTO media_objects(account_id,object_key,bucket,content_type,byte_size,deleted_at) VALUES($1,$2,'chat-media',$3,$4,$5) RETURNING id::text AS id`,
        [account, path, photo.type ?? 'image/webp', photo.bytes?.length ?? 1, photo.deleted ? new Date() : null]);
      if (photo.bytes) h.objects.set(storageKey('chat-media', path, { accountId: account }), photo.bytes);
    }
    await q('INSERT INTO shop_product_images(account_id,product_id,media_id,url,position) VALUES($1,$2,$3,$4,$5)', [account, id, media, photo.url ?? null, position]);
  }
  return id;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Written ads on PostgreSQL', { timeout: 120_000 }, () => {
  let webp: Buffer;
  beforeAll(async () => {
    for (const [name, value] of Object.entries({ S3_ENDPOINT: 'https://s3.example.test', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' })) vi.stubEnv(name, value);
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    for (const [account, user, name] of [[accountA, adminA, 'Asha'], [accountB, adminB, 'Binu']]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,$3,'test-only-hash')", [user, `${user}@example.invalid`, name]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Written',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin')", [account, user]);
      await q("INSERT INTO profiles(user_id,email,full_name,account_id,account_role) VALUES($1,$2,$3,$4,'admin') ON CONFLICT (user_id) DO NOTHING", [user, `${user}@example.invalid`, name, account]);
    }
    webp = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#c02040' } }).webp().toBuffer();
  });
  beforeEach(async () => {
    h.objects.clear(); h.uploads = [];
    await q('DELETE FROM meta_ad_written WHERE account_id = ANY($1::uuid[])', [[accountA, accountB]]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[adminA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('tells the Ads page only while the switch is on', async () => {
    vi.stubEnv('AD_WRITTEN_ADS_ENABLED', '');
    expect(await getAdManageView(A)).not.toHaveProperty('writtenAds');
    vi.stubEnv('AD_WRITTEN_ADS_ENABLED', 'true');
    expect(await getAdManageView(A)).toMatchObject({ writtenAds: true });
  });

  it('keeps, lists, opens and deletes, with who and when', async () => {
    const first = await keep();
    const second = await keep(A, { about: 'Diyas', linkUrl: 'javascript:alert(1)' });
    expect(first).toMatchObject({ kind: 'website', shape: 'tall', about: 'Lamps', people: 'homes', linkUrl: 'https://shop.test/a', byName: 'Asha', productPhoto: false, variants: TEXTS });
    expect(Date.now() - Date.parse(first.createdAt)).toBeLessThan(60_000);
    const list = await listWritten(A);
    expect(list.map((w) => [w.id, w.linkUrl])).toEqual([[second.id, ''], [first.id, 'https://shop.test/a']]);
    expect(list[0]).not.toHaveProperty('variants');
    expect(await openWritten(A, first.id)).toEqual(first);
    await deleteWritten(A, first.id);
    expect(await failure(openWritten(A, first.id))).toBe('not_found');
    expect(await failure(deleteWritten(A, first.id))).toBe('not_found');
    expect(await q("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='meta_ads.written_delete'", [accountA])).toEqual([{ n: 1 }]);
  });

  it('is paid once: of two equal requests at once one writes, and later ones get the kept texts', async () => {
    const request = input();
    const both = await Promise.all([1, 2, 3].map(() => claimWritten(A, request).catch((e) => e.code)));
    expect(both.sort()).toEqual(['change_pending', 'change_pending', 'claimed']);
    expect(await listWritten(A)).toEqual([]);
    const kept = (await finishWritten(A, request, 'From the page', TEXTS))!;
    expect(kept.about).toBe('From the page');
    expect(await claimWritten(A, request)).toEqual(kept);
    // What is kept is not written over or dropped by a late answer.
    expect((await finishWritten(A, request, 'Other', [{ ...TEXTS[0], headline: 'Other' }]))!.variants).toEqual(TEXTS);
    await dropClaim(A, request.requestId);
    expect(await listWritten(A)).toHaveLength(1);
  });

  it('frees a request that failed at once, and one of a killed process after ten minutes', async () => {
    const request = input();
    await claimWritten(A, request);
    await dropClaim(A, request.requestId);
    expect(await claimWritten(A, request)).toBe('claimed');
    expect(await failure(claimWritten(A, request))).toBe('change_pending');
    await q("UPDATE meta_ad_written SET created_at = now() - interval '11 minutes' WHERE account_id=$1", [accountA]);
    expect(await claimWritten(A, request)).toBe('claimed');
  });

  it('removes nothing by itself when the list is full, and keeps again after a delete', async () => {
    await q(`INSERT INTO meta_ad_written(account_id,request_id,kind,shape,variants,created_by) SELECT $1, gen_random_uuid(), 'website', 'square', $2::jsonb, $3 FROM generate_series(1, ${MAX_WRITTEN})`,
      [accountA, JSON.stringify(TEXTS), adminA]);
    // Written but not listed: the same request is still paid once, also while it runs.
    const extra = input();
    const both = await Promise.all([1, 2].map(() => claimWritten(A, extra).catch((e) => e.code)));
    expect(both.sort()).toEqual(['change_pending', 'claimed']);
    const answer = (await finishWritten(A, extra, 'Extra', TEXTS))!;
    expect(answer).toMatchObject({ unlisted: true, about: 'Extra', variants: TEXTS });
    expect(await claimWritten(A, extra)).toEqual(answer);
    expect(await failure(openWritten(A, answer.id))).toBe('not_found');
    const list = await listWritten(A);
    expect(list).toHaveLength(MAX_WRITTEN);
    expect(list.map((w) => w.id)).not.toContain(answer.id);
    await deleteWritten(A, list[0].id);
    const next = input();
    expect(await claimWritten(A, next)).toBe('claimed');
    expect(await finishWritten(A, next, 'Next', TEXTS)).not.toHaveProperty('unlisted');
    expect(await listWritten(A)).toHaveLength(MAX_WRITTEN);
    expect(await claimWritten(B, input())).toBe('claimed');
    // Nor does the export of the workspace have it, or one still being written.
    await claimWritten(A, input());
    const sink = { write: async () => undefined, finish: async () => 0, abort: async () => undefined } as unknown as ExportSink;
    expect((await buildWorkspaceExport(accountA, randomUUID(), sink)).written_ads).toBe(MAX_WRITTEN);
    expect(await buildWorkspaceExport(accountB, randomUUID(), sink)).not.toHaveProperty('written_ads');
    // The unlisted one goes after a day, kept ones never.
    await q("UPDATE meta_ad_written SET created_at = now() - interval '2 days' WHERE account_id=$1", [accountA]);
    await claimWritten(A, input());
    expect(await q('SELECT count(*)::int AS n FROM meta_ad_written WHERE account_id=$1 AND variants IS NOT NULL', [accountA])).toEqual([{ n: MAX_WRITTEN }]);
    expect(await q('SELECT 1 FROM meta_ad_written WHERE id=$1', [answer.id])).toEqual([]);
    // Also where nobody writes again: the hourly clean-up, in every workspace.
    await q(`INSERT INTO meta_ad_written(account_id,request_id,kind,shape,variants,created_by,listed,created_at)
      SELECT account_id, gen_random_uuid(), 'website', 'square', texts, $3, listed, now() - age FROM unnest($1::uuid[]) account_id,
        (VALUES ($2::jsonb, false, interval '25 hours'), (NULL, true, interval '25 hours'), ($2::jsonb, false, interval '1 hour'), ($2::jsonb, true, interval '900 days')) v(texts, listed, age)`,
      [[accountA, accountB], JSON.stringify(TEXTS), adminA]);
    const count = async (account: string) => (await q('SELECT count(*)::int AS n FROM meta_ad_written WHERE account_id=$1', [account]))[0].n;
    const before = [await count(accountA), await count(accountB)];
    expect((await runDataRetentionSweep()).unlistedAds).toBeGreaterThanOrEqual(4);
    expect([await count(accountA), await count(accountB)]).toEqual(before.map((n) => n - 2));
  });

  it('refuses a link with a NUL before the database', () => {
    expect(parseWrittenInput({ requestId: randomUUID(), linkUrl: 'https://shop.test/a\u0000b' }, 'website')).toBeNull();
    expect(input({ about: 'La\u0000mps' }).about).toBe('Lamps');
  });

  it('belongs to one workspace and to its admins', async () => {
    const mine = await keep(A, { productId: await product(accountA, [{ key: 'own.webp', bytes: webp }]) });
    expect(await listWritten(B)).toEqual([]);
    for (const attempt of [openWritten, deleteWritten, addProductPhoto]) expect(await failure(attempt(B, mine.id, '1'))).toBe('not_found');
    for (const role of ['agent', 'viewer'] as const) {
      const low = { ...A, role };
      for (const attempt of [listWritten, openWritten, deleteWritten, addProductPhoto]) expect(await failure(attempt(low, mine.id, '1'))).toBe('forbidden');
      expect(await failure(claimWritten(low, input()))).toBe('forbidden');
    }
    expect(h.uploads).toEqual([]);
    // The app role reads its own workspace only and writes nothing.
    const count = (account: string) => withTenant({ accountId: account, userId: adminB, role: 'admin' }, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM meta_ad_written`);
    expect([await count(accountA), await count(accountB)]).toEqual([[{ n: 1 }], [{ n: 0 }]]);
    await expect(withTenant(A, (tx) => tx.$executeRaw`DELETE FROM meta_ad_written`)).rejects.toThrow();
    // Another workspace's product is not taken over.
    const foreign = await keep(B, { productId: await product(accountA, [{ key: 'other.webp', bytes: webp }]) });
    expect(foreign.productPhoto).toBe(false);
    expect(await addProductPhoto(B, foreign.id, '1')).toBeNull();
  });

  it('makes the product\'s own photo a JPEG for the chosen ad account, and never fetches an address', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    const kept = await keep(A, { productId: await product(accountA, [{ url: 'https://cdn.test/first.png' }, { key: 'gone.webp', bytes: webp, deleted: true }, { key: 'photo.webp', bytes: webp }]) });
    expect(kept.productPhoto).toBe(true);
    const picture = await addProductPhoto(A, kept.id, '555');
    expect(picture).toMatchObject({ hash: 'abc', url: null });
    expect(picture!.preview).toMatch(/^data:image\/jpeg;base64,/);
    expect(h.uploads).toEqual([[accountA, '555', 0xff]]);
    h.uploads = [];
    for (const photos of [[{ url: 'https://cdn.test/only.png' }], [{ key: 'text.webp', bytes: Buffer.from('<svg/>') }], [{ key: 'missing.webp' }], [{ key: 'a.pdf', type: 'application/pdf', bytes: webp }], []]) {
      const other = await keep(A, { productId: await product(accountA, photos.map((p) => ('key' in p ? { ...p, key: `${randomUUID()}-${p.key}` } : p))) });
      expect(await addProductPhoto(A, other.id, '555')).toBeNull();
    }
    expect(h.uploads).toEqual([]);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });
});
