// The Instagram account filter (`?account=`) of Instagram › Home and Insights on
// a real PostgreSQL: a workspace with two Instagram accounts sees each one's
// figures alone, and naming another workspace's account id returns nothing of
// either workspace (no error that would reveal the id).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAnalytics } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { instagramContactSeries } from './contact-series';
import { commentFunnel } from './funnel';
import { instagramHomeSummary } from './home-summary';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const cShop = randomUUID(), cStudio = randomUUID(), cB = randomUUID();
const convShop = randomUUID(), convStudio = randomUUID(), convB = randomUUID();
const viewer: TenantContext = { accountId: A, userId: viewerA, role: 'viewer' };
const range = parseRange({ from: '2026-10-01', to: '2026-10-03' }, 'UTC', new Date('2026-11-03T00:00:00Z'));
// The home summary's last 7 days, read on 5 October.
const now = new Date('2026-10-05T00:00:00Z');
const seed = String(Date.now()).slice(-9);
let db: pg.Client;
let shop = '', studio = '', igB = '';
let n = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

describe.skipIf(!ownerUrl || !appUrl)('Instagram account filter (Home, Insights) on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'IG filter', 'test-only-hash' FROM unnest($1::uuid[]) x", [[viewerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Filter A',$2),($3,'Filter B',$4)", [A, viewerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'viewer'),($3,$4,'owner')", [A, viewerA, B, ownerB]);
    const addAccount = async (account: string, user: string, igUser: string, username: string) => (await q(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,$3,'x',ARRAY['instagram_business_basic'],$4) RETURNING id`, [account, igUser, username, user])).rows[0].id as string;
    shop = await addAccount(A, viewerA, `76${seed}`, 'shop');
    studio = await addAccount(A, viewerA, `77${seed}`, 'studio');
    igB = await addAccount(B, ownerB, `78${seed}`, 'other');
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES
      ($1,$4,$5,'Shop fan','919800000051'),($2,$4,$5,'Studio fan','919800000052'),($3,$6,$7,'B fan','919800000053')`,
    [cShop, cStudio, cB, A, viewerA, B, ownerB]);
    await q(`INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id,created_at) VALUES
      ($1,$2,$3,$4,'2026-10-01T08:00:00Z'),($1,$5,$6,$7,'2026-10-01T08:00:00Z'),($8,$9,$10,$11,'2026-10-01T08:00:00Z')`,
    [A, cShop, shop, `2${seed}1`, cStudio, studio, `2${seed}2`, B, cB, igB, `2${seed}3`]);
    await q(`INSERT INTO conversations(id,account_id,user_id,contact_id,channel,instagram_account_id) VALUES
      ($1,$4,$5,$6,'instagram',$7),($2,$4,$5,$8,'instagram',$9),($3,$10,$11,$12,'instagram',$13)`,
    [convShop, convStudio, convB, A, viewerA, cShop, shop, cStudio, studio, B, ownerB, cB, igB]);
    // Automated messages on 2 October: two on shop, one on studio, one in B.
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at) VALUES
      ($1,$2,'bot','text','a','sent','2026-10-02T10:00:00Z'),($1,$2,'bot','text','b','delivered','2026-10-02T10:00:00Z'),
      ($1,$3,'bot','text','c','sent','2026-10-02T10:00:00Z'),($4,$5,'bot','text','d','sent','2026-10-02T10:00:00Z')`,
    [A, convShop, convStudio, B, convB]);
    const comment = (account: string, ig: string, media: string, lead: boolean) => q(
      `INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,received_at,lead_captured_at)
       VALUES($1,$2,$3,$4,'2026-10-02T10:00:00Z',$5)`,
      [account, ig, `18${seed}${String(++n).padStart(4, '0')}`, media, lead ? '2026-10-02T10:05:00Z' : null]);
    await comment(A, shop, '901', true);
    await comment(A, shop, '901', false);
    await comment(A, studio, '902', false);
    await comment(B, igB, '903', true);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[viewerA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('narrows the comment funnel to one account; another workspace\'s account id returns nothing', async () => {
    const funnel = (account: string | null) => runAnalytics(viewer, (tx) => commentFunnel(tx, A, range, 'post', account));
    expect((await funnel(null)).totals.comments).toBe(3);
    expect((await funnel(shop)).rows).toEqual([expect.objectContaining({ id: '901', comments: 2, leads: 1 })]);
    expect((await funnel(studio)).rows).toEqual([expect.objectContaining({ id: '902', comments: 1, leads: 0 })]);
    const crossed = await funnel(igB);
    expect(crossed.totals.comments).toBe(0);
    expect(crossed.rows).toEqual([]);
  });

  it('narrows the contact series to one account; another workspace\'s account id counts nobody', async () => {
    const total = async (account: string | null) =>
      (await runAnalytics(viewer, (tx) => instagramContactSeries(tx, A, range, account))).at(-1)?.total;
    expect(await total(null)).toBe(2);
    expect(await total(shop)).toBe(1);
    expect(await total(igB)).toBe(0);
  });

  it('narrows the home summary\'s last 7 days to one account; another workspace\'s account id shows nothing', async () => {
    const all = await instagramHomeSummary(viewer, now);
    expect(all.lastDays.automatedMessages).toBe(3);
    expect(all.lastDays.leads).toBe(1);

    const onShop = await instagramHomeSummary(viewer, now, shop);
    expect(onShop.lastDays.topPosts).toEqual([{ id: '901', comments: 2, leads: 1 }]);
    expect(onShop.lastDays.automatedMessages).toBe(2);
    expect(onShop.lastDays.leads).toBe(1);

    const onStudio = await instagramHomeSummary(viewer, now, studio);
    expect(onStudio.lastDays.topPosts).toEqual([{ id: '902', comments: 1, leads: 0 }]);
    expect(onStudio.lastDays.automatedMessages).toBe(1);
    expect(onStudio.lastDays.leads).toBe(0);

    const crossed = await instagramHomeSummary(viewer, now, igB);
    expect(crossed.lastDays).toMatchObject({ topFlows: [], topPosts: [], leads: 0, topLeadFlow: null, automatedMessages: 0 });
    // The defaults stay the workspace's own.
    expect(crossed.defaults).toEqual(all.defaults);
  });
});
