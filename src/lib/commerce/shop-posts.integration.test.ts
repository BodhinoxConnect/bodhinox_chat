import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { withPublicShop } from './public-shop';
import { loadShopPost, loadShopPosts, postMediaIds } from './public-posts';
import { createPost, deletePost, getPost, listPosts, parsePostInput, savePost } from './shop-posts';

// The shop's own articles on PostgreSQL: each workspace sees only its own, agents read but never write, a stale save is refused,
// and visitors get only posts whose moment has come.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

type Staff = TenantContext & { userId: string };
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), picture = randomUUID(), foreignPicture = randomUUID();
const handle = `bl-${account.slice(0, 8)}`, otherHandle = `bl-${other.slice(0, 8)}`;
const admin: Staff = { accountId: account, userId: owner, role: 'admin' };
const agent: Staff = { ...admin, role: 'agent' };
const stranger: Staff = { accountId: other, userId: owner, role: 'admin' };
let db: pg.Client;

const post = (body: Record<string, unknown>) => parsePostInput({ title: 'Neem oil', ...body });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('shop articles on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'Blog owner','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Blog shop',$3),($2,'Blog other',$3)", [account, other, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    await q(`INSERT INTO media_objects(id,account_id,uploaded_by,object_key,bucket,content_type,byte_size,original_name,in_library)
      VALUES($1,$2,$5,'bl/a.png','chat-media','image/png',10,'a.png',true),($3,$4,$5,'bl/b.png','chat-media','image/png',10,'b.png',true)`,
      [picture, account, foreignPicture, other, owner]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness'),($3,$4,true,'fashion')",
      [account, handle, other, otherHandle]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('keeps addresses unique per workspace and refuses a stale save or a taken address', async () => {
    const first = await createPost(admin, post({}));
    const second = await createPost(admin, post({}));
    expect([first.slug, second.slug]).toEqual(['neem-oil', 'neem-oil-2']);
    expect((await createPost(stranger, post({}))).slug).toBe('neem-oil');
    await expect(savePost(admin, second.id, post({ slug: 'neem-oil' }), second.version)).rejects.toMatchObject({ code: 'invalid', detail: { field: 'slug' } });
    const saved = await savePost(admin, first.id, post({ slug: first.slug, body: 'Words.' }), first.version);
    expect(saved).toMatchObject({ slug: 'neem-oil', body: 'Words.', version: 2, status: 'draft' });
    await expect(savePost(admin, first.id, post({}), 1)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('shows another workspace nothing and lets an agent only read', async () => {
    const made = await createPost(admin, post({ title: 'Private' }));
    await expect(getPost(stranger, made.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(savePost(stranger, made.id, post({}), made.version)).rejects.toMatchObject({ code: 'not_found' });
    await expect(deletePost(stranger, made.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await listPosts(stranger)).posts.map((p) => p.id)).not.toContain(made.id);
    expect((await getPost(agent, made.id)).title).toBe('Private');
    await expect(createPost(agent, post({}))).rejects.toThrow();
    await expect(savePost(agent, made.id, post({}), made.version)).rejects.toThrow();
    await expect(deletePost(agent, made.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await getPost(admin, made.id)).version).toBe(made.version);
    await expect(createPost(admin, post({ image: `media:${foreignPicture}` }))).rejects.toMatchObject({ detail: { field: 'image' } });
    await expect(createPost(admin, post({ productIds: [randomUUID()] }))).rejects.toMatchObject({ detail: { field: 'productIds' } });
  });

  it('gives visitors a post and its picture only once its moment has come', async () => {
    const planned = await createPost(admin, post({ title: 'Later', image: `media:${picture}`, tags: ['soon'], publish: 'at', publishAt: '2099-01-01T00:00:00Z' }));
    expect(planned.status).toBe('scheduled');
    expect(await loadShopPost(handle, 'later')).toBeNull();
    expect((await loadShopPosts(handle, { tag: 'soon' }))?.posts).toEqual([]);
    expect(await withPublicShop(handle, (tx, a) => postMediaIds(tx, a, picture))).toEqual([]);

    const live = await savePost(admin, planned.id, post({ title: 'Later', slug: 'later', image: `media:${picture}`, tags: ['soon'], publish: 'now' }), planned.version);
    expect(live.status).toBe('published');
    expect((await loadShopPost(handle, 'later'))?.post.image).toBe(`/api/public/store/${handle}/media/${picture}`);
    expect((await loadShopPosts(handle, { tag: 'soon' }))?.posts.map((p) => p.slug)).toEqual(['later']);
    expect(await withPublicShop(handle, (tx, a) => postMediaIds(tx, a, picture))).toEqual([picture]);
    expect(await loadShopPost(otherHandle, 'later')).toBeNull();
    // Saving a live post again keeps its date.
    const again = await savePost(admin, live.id, post({ title: 'Later still', slug: 'later', publish: 'now' }), live.version);
    expect(again.publishedAt).toBe(live.publishedAt);
    await deletePost(admin, again.id);
    expect(await loadShopPost(handle, 'later')).toBeNull();
  });
});
