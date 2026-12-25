import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { loadFormChoices, loadSectionForms, loadSectionPosts, postsKey } from '@/lib/commerce/shop-section-data';

// What the form and article sections read, on PostgreSQL: only live forms and published articles, and only this workspace's.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const account = randomUUID(), other = randomUUID(), owner = randomUUID(), live = randomUUID(), draft = randomUUID(), theirs = randomUUID();
const key = () => randomUUID().replace(/-/g, '').slice(0, 12);
let db: pg.Client;

const agent = { accountId: account, userId: owner, role: 'agent' as const };
const forms = [live, draft, theirs].map((form) => ({ type: 'form' as const, settings: { form }, items: [] }));
const posts = (settings: Record<string, unknown>) => [{ type: 'blog_posts' as const, settings: settings as never, items: [] }];

describe.skipIf(!ownerUrl || !appUrl)('form and article sections on PostgreSQL', { timeout: 120_000 }, () => {
  const before = process.env.WEB_FORMS_ENABLED;
  beforeAll(async () => {
    process.env.WEB_FORMS_ENABLED = 'true';
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'SD owner','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'SD shop',$3),($2,'SD other',$3)", [account, other, owner]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    for (const [id, accountId, status] of [[live, account, 'live'], [draft, account, 'draft'], [theirs, other, 'live']]) {
      await q("INSERT INTO web_forms(id,account_id,public_key,name,definition,status) VALUES($1,$2,$3,'Enquiry','{}',$4)", [id, accountId, key(), status]);
    }
    const post = (accountId: string, slug: string, tags: string[], published: string | null) =>
      q('INSERT INTO shop_posts(account_id,slug,title,tags,published_at) VALUES($1,$2,$2,$3,$4)', [accountId, slug, tags, published]);
    await post(account, 'older', ['News'], '2020-01-01T00:00:00Z');
    await post(account, 'newer', [], '2021-01-01T00:00:00Z');
    await post(account, 'unfinished', ['News'], null);
    await post(account, 'later', ['News'], '2999-01-01T00:00:00Z');
    await post(other, 'foreign', ['News'], '2021-01-01T00:00:00Z');
  });

  afterAll(async () => {
    process.env.WEB_FORMS_ENABLED = before;
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('gives only the live forms of this workspace, and none while forms are off', async () => {
    const found = await withTenant(agent, (tx) => loadSectionForms(tx, account, forms));
    expect(Object.keys(found)).toEqual([live]);
    expect(Object.keys(found[live]).sort()).toEqual(['key', 'name']);
    expect(Object.keys(await withTenant(agent, (tx) => loadFormChoices(tx, account)))).toEqual([live]);
    process.env.WEB_FORMS_ENABLED = 'false';
    expect(await withTenant(agent, (tx) => loadSectionForms(tx, account, forms))).toEqual({});
    process.env.WEB_FORMS_ENABLED = 'true';
  });

  it('gives published articles of this workspace, newest first, by tag and number', async () => {
    const read = async (settings: Record<string, unknown>) =>
      (await withTenant(agent, (tx) => loadSectionPosts(tx, account, posts(settings))))[postsKey(settings as never)].map((p) => p.slug);
    expect(await read({})).toEqual(['newer', 'older']);
    expect(await read({ tag: 'news' })).toEqual(['older']);
    expect(await read({ postCount: 2, tag: "x' OR 1=1 --" })).toEqual([]);
  });

  it('shows another workspace nothing, even when asked for this one', async () => {
    const found = await withTenant({ accountId: other, userId: owner, role: 'owner' }, async (tx) => ({
      forms: await loadSectionForms(tx, account, forms), posts: await loadSectionPosts(tx, account, posts({})),
    }));
    expect(found.forms).toEqual({});
    expect(found.posts[postsKey({})]).toEqual([]);
  });
});
