// One Facebook Page used for lead forms (Meta Ads), Instagram and Messenger, through the real connect and disconnect code on
// PostgreSQL: in either order, in one workspace or two, what the other connection receives never stops. Meta is a
// stubbed fetch that keeps one field list per Page and replaces it on every write (or adds to it, in `adds` mode).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { disconnect as disconnectInstagram } from '@/lib/instagram/connection';
import { connectPageAccount, sealPick } from '@/lib/instagram/page-login';
import { connectUnifiedAccount, sealUnifiedPick } from '@/lib/instagram/unified-login';
import { disconnect as disconnectAds, finishConnection } from '@/lib/meta-ads/connection';
import { connectPages, disconnectPage, listPages } from '@/lib/messenger/connection';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';

const APP = '1659296118988721';
const seed = String(Date.now()).slice(-9);
const PAGE = `81${seed}`, IG = `82${seed}`, AD_ACCOUNT = `83${seed}`;
const IG_SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages'];
const MESSENGER_SCOPES = ['pages_show_list', 'pages_manage_metadata', 'pages_messaging'];
const LEAD_SCOPES = ['leads_retrieval', 'pages_manage_metadata', 'pages_read_engagement', 'pages_manage_ads'];

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The Page at Meta: our app's fields (null = not on the Page) and the tokens that asked. */
const meta = { fields: null as string[] | null, tokens: [] as string[], readFails: false, adds: false };
const onPage = () => meta.fields && [...meta.fields].sort();

describe.skipIf(!fixtureDatabaseUrls())('one Page for ads and Instagram on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const admin = (t: TenantFixture) => ({ accountId: t.accountId, userId: t.users.admin.userId, role: 'admin' as const });
  /** Every token of a workspace carries its name, so a borrowed one shows. */
  const token = (t: TenantFixture, what: string) => `EAAG-test-only-${t === pair.a ? 'A' : 'B'}-${what}`;
  const igRow = async (t: TenantFixture) => (await fixtureOwnerPool().query(
    "SELECT id::text FROM instagram_accounts WHERE account_id=$1 AND ig_user_id=$2 AND status<>'disconnected'", [t.accountId, IG])).rows[0]?.id as string;

  const tryMessenger = (t: TenantFixture) => connectPages(admin(t), { pageIds: [PAGE], pickCookie: sealPick({
    accountId: `messenger:${t.accountId}`, userId: t.users.admin.userId, expiresAt: Date.now() + 60_000, userToken: token(t, 'ms'), scopes: MESSENGER_SCOPES }) });
  const connect = {
    ads: async (t: TenantFixture) => {
      await fixtureOwnerPool().query(`INSERT INTO meta_ad_connections(account_id,connected_by,status,user_token_enc,scopes) VALUES($1,$2,'pending',$3,$4::text[])`,
        [t.accountId, t.users.admin.userId, encrypt(token(t, 'ads')), LEAD_SCOPES]);
      return finishConnection(admin(t), { adAccountId: AD_ACCOUNT, pageId: PAGE });
    },
    unified: (t: TenantFixture) => connectUnifiedAccount(admin(t), { instagramUserId: IG, pickCookie: sealUnifiedPick({
      accountId: t.accountId, userId: t.users.admin.userId, expiresAt: Date.now() + 60_000, token: token(t, 'ig'), tokenExpiresAt: null,
      scopes: IG_SCOPES, clientBusinessId: null, configId: '111222333', accounts: [{ id: IG, username: 'shop' }] }) }),
    page: (t: TenantFixture) => connectPageAccount(admin(t), { instagramUserId: IG, pickCookie: sealPick({
      accountId: t.accountId, userId: t.users.admin.userId, expiresAt: Date.now() + 60_000, userToken: token(t, 'ig'), scopes: IG_SCOPES }) }),
    messenger: async (t: TenantFixture) => { expect((await tryMessenger(t)).failed).toEqual([]); },
  };
  const disconnect = {
    ads: (t: TenantFixture) => disconnectAds(admin(t)),
    instagram: async (t: TenantFixture) => disconnectInstagram(admin(t), await igRow(t)),
    messenger: async (t: TenantFixture) => disconnectPage(admin(t), (await listPages(admin(t)))[0].id),
  };
  const FIELDS = { ads: ['leadgen'], unified: ['feed'], page: ['messages', 'messaging_postbacks'],
    messenger: ['message_echoes', 'messages', 'messaging_postbacks'] };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'page-subscription' });
    // The fixture may bring connections of its own: this test makes them itself.
    for (const { accountId } of [pair.a, pair.b])
      await fixtureOwnerPool().query("UPDATE meta_ad_connections SET status='disconnected' WHERE account_id=$1", [accountId]);
  }, 120_000);
  beforeEach(() => {
    for (const [key, value] of Object.entries({
      INSTAGRAM_ENABLED: 'true', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
      META_APP_ID: APP, META_APP_SECRET: 'test-only-secret', META_APP_SECRET_PRIMARY: 'test-only-secret', INSTAGRAM_UNIFIED_CONFIG_ID: '111222333',
      INSTAGRAM_APP_ID: '1234567890', INSTAGRAM_APP_SECRET: 'test-only-ig-secret', INSTAGRAM_PAGE_LOGIN_ENABLED: 'true',
      META_ADS_ENABLED: 'true', META_ADS_LOGIN_CONFIG_ID: '444555666',
      MESSENGER_ENABLED: 'true', MESSENGER_LOGIN_CONFIG_ID: '777888999', META_PAGE_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
    })) vi.stubEnv(key, value);
    Object.assign(meta, { fields: null, tokens: [], readFails: false, adds: false });
    fetchMock.mockReset().mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input)), method = init?.method ?? 'GET';
      const bearer = String((init?.headers as Record<string, string>)?.Authorization ?? '').replace('Bearer ', '');
      if (url.pathname.endsWith('/me/adaccounts')) return json({ data: [{ account_id: AD_ACCOUNT, name: 'Main', currency: 'INR' }] });
      if (url.pathname.endsWith('/me/accounts'))
        return json({ data: [{ id: PAGE, name: 'Shop', access_token: `${bearer}-page`, tasks: ['MESSAGING', 'MODERATE'], instagram_business_account: { id: IG, username: 'shop' } }] });
      if (url.pathname.endsWith(`/${PAGE}/subscribed_apps`)) {
        meta.tokens.push(bearer);
        if (method === 'GET') return meta.readFails ? json({ error: { code: 2 } }, 500)
          : json({ data: meta.fields ? [{ id: APP, name: 'Ours', subscribed_fields: meta.fields }] : [] });
        const sent = url.searchParams.get('subscribed_fields')?.split(',') ?? [];
        meta.fields = method === 'DELETE' ? null : [...new Set([...(meta.adds ? meta.fields ?? [] : []), ...sent])];
        return json({ success: true });
      }
      if (url.pathname.endsWith(`/${IG}/subscribed_apps`)) return json({ success: true });
      return json({ error: { code: 100 } }, 400);
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  const orders = (['unified', 'page'] as const).flatMap((kind) => ([true, false] as const).flatMap((adsFirst) =>
    ([true, false] as const).flatMap((adsLeaves) => ([false, true] as const).map((twoWorkspaces) => ({ kind, adsFirst, adsLeaves, twoWorkspaces })))));
  it.each(orders)('$kind login, ads connect first: $adsFirst, ads disconnect first: $adsLeaves, two workspaces: $twoWorkspaces', async ({ kind, adsFirst, adsLeaves, twoWorkspaces }) => {
    const ads = pair.a, ig = twoWorkspaces ? pair.b : pair.a;
    if (adsFirst) { await connect.ads(ads); await connect[kind](ig); } else { await connect[kind](ig); await connect.ads(ads); }
    expect(onPage()).toEqual([...FIELDS.ads, ...FIELDS[kind]].sort());

    meta.tokens = [];
    if (adsLeaves) await disconnect.ads(ads); else await disconnect.instagram(ig);
    expect(onPage()).toEqual(adsLeaves ? FIELDS[kind] : FIELDS.ads);
    // Only the token of the workspace that disconnects is used.
    expect(meta.tokens.length).toBeGreaterThan(0);
    const mine = (adsLeaves ? ads : ig) === pair.a ? '-A-' : '-B-';
    expect(meta.tokens.every((t) => t.includes(mine))).toBe(true);

    if (adsLeaves) await disconnect.instagram(ig); else await disconnect.ads(ads);
    expect(meta.fields).toBeNull();
  });

  // Three uses for two workspaces: ads and Messenger in A, Instagram in B. Every order: page-subscription.test.ts.
  const rounds = [['ads', 'ig', 'messenger'], ['messenger', 'ads', 'ig'], ['ig', 'messenger', 'ads']] as const;
  it.each((['page', 'unified'] as const).flatMap((kind) => rounds.flatMap((connects) => rounds.map((leaves) => ({ kind, connects, leaves })))))(
    'lead forms, Instagram ($kind) and Messenger: connected $connects, disconnected $leaves', async ({ kind, connects, leaves }) => {
      const whole = (live: readonly (typeof rounds)[number][number][]) =>
        expect(onPage()).toEqual(live.length ? [...new Set(live.flatMap((use) => FIELDS[use === 'ig' ? kind : use]))].sort() : null);
      for (const [i, use] of connects.entries()) {
        await (use === 'ig' ? connect[kind](pair.b) : connect[use](pair.a));
        whole(connects.slice(0, i + 1));
      }
      for (const [i, use] of leaves.entries()) {
        meta.tokens = [];
        await (use === 'ig' ? disconnect.instagram(pair.b) : disconnect[use](pair.a));
        expect(meta.tokens.every((t) => t.includes(use === 'ig' ? '-B-' : '-A-'))).toBe(true);
        whole(leaves.slice(i + 1));
      }
    });

  it('a Page whose list was replaced before this change gets the other workspace\'s field back on disconnect', async () => {
    await connect.unified(pair.b);
    await connect.ads(pair.a);
    meta.fields = ['leadgen'];
    const answer = JSON.stringify(await disconnect.ads(pair.a));
    expect(onPage()).toEqual(['feed']);
    expect(answer).not.toContain(pair.b.accountId);
    await disconnect.instagram(pair.b);
    expect(meta.fields).toBeNull();
  });

  it('fields left by a connection that ended with a dead token go with the next disconnect', async () => {
    await connect.page(pair.b);
    await connect.ads(pair.a);
    await fixtureOwnerPool().query("UPDATE instagram_accounts SET status='disconnected', access_token_enc=NULL WHERE account_id=$1", [pair.b.accountId]);
    await disconnect.ads(pair.a);
    expect(meta.fields).toBeNull();
  });

  it.each(['unified', 'page'] as const)('when Meta only ever adds fields, a %s login keeps the Page until the last disconnect', async (kind) => {
    meta.adds = true;
    await connect.ads(pair.a);
    await connect[kind](pair.b);
    await disconnect.ads(pair.a);
    expect(onPage()).toEqual(expect.arrayContaining(FIELDS[kind]));
    await disconnect.instagram(pair.b);
    expect(meta.fields).toBeNull();
  });

  it('while Meta\'s list cannot be read, a disconnect never takes the app from a Page the other workspace uses', async () => {
    await connect.unified(pair.b);
    await connect.ads(pair.a);
    meta.readFails = true;
    expect((await disconnect.ads(pair.a))?.status).toBe('disconnected');
    expect(onPage()).toEqual(['feed', 'leadgen']);
    await disconnect.instagram(pair.b);
    expect(meta.fields).toBeNull();
  });

  it('while Meta\'s list cannot be read, Messenger is not connected and its disconnect takes nothing: a hand-made feed stays', async () => {
    // An older Unified account without a stored Page: nothing in the database names its use.
    meta.fields = ['feed'];
    meta.readFails = true;
    expect(await tryMessenger(pair.a)).toEqual({ connected: [], failed: [{ pageId: PAGE, code: 'meta_error' }] });
    expect([onPage(), await listPages(admin(pair.a)).then((pages) => pages.filter((p) => p.status !== 'disconnected'))]).toEqual([['feed'], []]);
    meta.readFails = false;
    await connect.messenger(pair.a);
    meta.readFails = true;
    await disconnect.messenger(pair.a);
    expect(onPage()).toEqual(['feed', ...FIELDS.messenger]);
    // The next change with a list that can be read clears what nobody needs.
    meta.readFails = false;
    await connect.messenger(pair.a);
    await disconnect.messenger(pair.a);
    expect(onPage()).toEqual(['feed']);
  });

  it.each(['ads', 'messenger'] as const)('%s disconnecting while an Instagram account is being saved keeps its fields', async (use) => {
    await connect[use](pair.a);
    meta.tokens = [];
    // Holds the save of the Instagram row (saveConnection's own lock) after its fields reached Meta.
    const holder = await fixtureOwnerPool().connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ig-conn:${pair.b.accountId}`]);
      const connecting = connect.page(pair.b);
      // Its list was read, written and read back.
      await vi.waitFor(() => expect(meta.tokens.filter((t) => t.includes('-B-'))).toHaveLength(3), { timeout: 10_000 });
      const leaving = disconnect[use](pair.a);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await holder.query('COMMIT');
      await Promise.all([connecting, leaving]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect(onPage()).toEqual(FIELDS.page);
    await disconnect.instagram(pair.b);
    expect(meta.fields).toBeNull();
  });

  it('connects of the same Page at the same moment wait for each other and lose no field', async () => {
    await Promise.all([connect.ads(pair.a), connect.unified(pair.b)]);
    expect(onPage()).toEqual(['feed', 'leadgen']);
    await Promise.all([disconnect.ads(pair.a), disconnect.instagram(pair.b)]);
    const { rows } = await fixtureOwnerPool().query("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND metadata::text LIKE $2", [pair.a.accountId, `%${pair.b.accountId}%`]);
    expect(rows[0].n).toBe(0);
  });
});
