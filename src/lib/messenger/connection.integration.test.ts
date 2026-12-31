// Connecting Facebook Pages for Messenger (v2.3-f) on a real PostgreSQL. Meta is a stubbed fetch with one field list per Page.
import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { dataError } from '@/lib/data/errors';
import { withTenant } from '@/lib/db/tenant';
import { sealPick as sealInstagramPick } from '@/lib/instagram/page-login';
import { decrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { checkPage, completeLogin, connectPages, disconnectPage, listChoices, listPages, startLogin } from './connection';

const APP = '1659296118988721', SCOPES = ['pages_show_list', 'pages_manage_metadata', 'pages_messaging'];
const digits = () => String(randomInt(1e11, 9e11));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const actor = (t: TenantFixture, role: 'admin' | 'agent' = 'admin') => ({ accountId: t.accountId, userId: t.users[role].userId, role });
const token = (t: TenantFixture, pair: TenantPair) => `EAAG-test-only-${t === pair.a ? 'A' : 'B'}`;

const meta = { fields: new Map<string, string[]>(), pages: [] as { id: string; tasks?: string[] | null }[], scopes: SCOPES, page: {} as Record<string, unknown>,
  refuse: null as null | { code: number; status: number }, tokens: [] as string[], onWrite: null as null | (() => Promise<void>) };
const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input)), method = init?.method ?? 'GET';
  const bearer = String((init?.headers as Record<string, string>)?.Authorization ?? '').replace('Bearer ', '');
  if (url.pathname.endsWith('/oauth/access_token')) return json({ access_token: url.searchParams.get('code') });
  if (url.pathname.endsWith('/debug_token')) return json({ data: { is_valid: true, app_id: APP, type: 'SYSTEM_USER', scopes: meta.scopes, ...(url.searchParams.get('input_token')!.includes('page') ? meta.page : {}) } });
  if (url.pathname.endsWith('/me/accounts')) return json({ data: meta.pages.map(({ id, tasks }) => ({ id, name: `Shop ${id}`, access_token: `${bearer}-page-${id}`, ...(tasks === null ? {} : { tasks: tasks ?? ['MESSAGING', 'MODERATE'] }) })) });
  const page = /\/(\d+)\/subscribed_apps$/.exec(url.pathname)?.[1];
  if (!page) return json({ error: { code: 100 } }, 400);
  meta.tokens.push(bearer);
  if (method === 'GET') return json({ data: meta.fields.has(page) ? [{ id: APP, subscribed_fields: meta.fields.get(page) }] : [] });
  if (meta.refuse) return json({ error: { code: meta.refuse.code, message: `text about ${bearer}` } }, meta.refuse.status);
  if (method === 'DELETE') meta.fields.delete(page);
  else { meta.fields.set(page, url.searchParams.get('subscribed_fields')!.split(',')); await meta.onWrite?.(); }
  return json({ success: true });
});

describe.skipIf(!fixtureDatabaseUrls())('Messenger Pages on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, page: string;
  let log: ReturnType<typeof vi.spyOn>;
  const sql = async <T = Record<string, unknown>>(text: string, args: unknown[] = []) => (await fixtureOwnerPool().query(text, args)).rows as T[];
  const row = async (t: TenantFixture, pageId = page) => (await sql<{ id: string; status: string; page_token_enc: string | null; connected_by_user_id: string; scopes: string[] }>(
    'SELECT * FROM messenger_pages WHERE account_id=$1 AND page_id=$2', [t.accountId, pageId]))[0];
  /** The whole login of an admin, up to the sealed choice. */
  const signIn = async (t: TenantFixture) => {
    const { url, stateCookie } = await startLogin(actor(t));
    return (await completeLogin(actor(t), { state: new URL(url).searchParams.get('state'), cookieState: stateCookie, code: token(t, pair) })).pickCookie;
  };
  const connect = async (t: TenantFixture, pageIds = [page]) => connectPages(actor(t), { pickCookie: await signIn(t), pageIds });
  const code = (work: Promise<unknown>) => work.then(() => null, (error: { code?: string }) => (error.code === 'P2010' ? dataError(error).code : error.code) ?? 'other');
  const audits = async (t: TenantFixture, action: string) => sql<{ metadata: unknown }>('SELECT metadata FROM audit_logs WHERE account_id=$1 AND action=$2 AND metadata->>\'pageId\'=$3', [t.accountId, action, page]);
  const uses = () => meta.fields.get(page) && [...meta.fields.get(page)!].sort();
  const MESSENGER = ['message_echoes', 'messages', 'messaging_postbacks'];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'messenger-connect' });
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
  }, 120_000);
  beforeEach(() => {
    for (const [key, value] of Object.entries({ MESSENGER_ENABLED: 'true', META_APP_ID: APP, META_APP_SECRET_PRIMARY: 'test-only-secret', MESSENGER_LOGIN_CONFIG_ID: '222',
      META_PAGE_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(key, value);
    page = digits();
    Object.assign(meta, { fields: new Map(), pages: [{ id: page }], scopes: SCOPES, page: {}, refuse: null, tokens: [], onWrite: null });
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('connects a shared Page: the token encrypted, unreadable for the app role and in no answer, audit or log', async () => {
    const pick = await signIn(pair.a);
    expect(pick).not.toContain('EAAG');
    const choices = await listChoices(actor(pair.a), pick);
    expect(choices).toEqual([{ pageId: page, name: `Shop ${page}`, connectable: true, missingTasks: [] }]);
    const outcome = await connectPages(actor(pair.a), { pickCookie: pick, pageIds: [page, page] });
    const saved = await row(pair.a);
    expect(outcome).toEqual({ connected: [{ id: saved.id, pageId: page }], failed: [] });
    expect(saved).toMatchObject({ status: 'active', connected_by_user_id: pair.a.users.admin.userId, scopes: SCOPES });
    expect(decrypt(saved.page_token_enc!)).toBe(`EAAG-test-only-A-page-${page}`);
    expect(uses()).toEqual(MESSENGER);
    expect(await audits(pair.a, 'messenger.connect')).toEqual([{ metadata: { pageId: page } }]);

    const views = await listPages(actor(pair.a, 'agent'));
    expect(views.find((v) => v.id === saved.id)).toMatchObject({ pageId: page, name: `Shop ${page}`, status: 'active', missingPermissions: [], lastErrorCode: null });
    expect(`${JSON.stringify([views, choices, outcome])} ${JSON.stringify(log.mock.calls)}`).not.toMatch(/EAAG|token_enc/);
    expect(await code(withTenant(actor(pair.a), (tx) => tx.$queryRaw`SELECT page_token_enc FROM messenger_pages`))).toBe('42501');
    // Not the other workspace's to see, check or end.
    expect((await listPages(actor(pair.b))).some((v) => v.id === saved.id)).toBe(false);
    expect(await code(checkPage(actor(pair.b), saved.id))).toBe('not_found');
    expect(await code(disconnectPage(actor(pair.b), saved.id))).toBe('not_found');
    expect((await row(pair.a)).status).toBe('active');
  });

  it("refuses another workspace's Page before Meta is asked, without naming the workspace", async () => {
    await connect(pair.a);
    const pick = await signIn(pair.b);
    meta.tokens = [];
    const outcome = await connectPages(actor(pair.b), { pickCookie: pick, pageIds: [page] });
    expect(outcome).toEqual({ connected: [], failed: [{ pageId: page, code: 'page_in_use' }] });
    expect([meta.tokens, await row(pair.b)]).toEqual([[], undefined]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(pair.a.accountId);
    // Once it is free, the other workspace may have it.
    await disconnectPage(actor(pair.a), (await row(pair.a)).id);
    expect((await connect(pair.b)).failed).toEqual([]);
  });

  it('two workspaces at once: one gets the Page, the other is refused and takes nothing from it', async () => {
    const outcomes = await Promise.all([connect(pair.a), connect(pair.b)]);
    expect(outcomes.flatMap((o) => o.connected)).toHaveLength(1);
    expect(outcomes.flatMap((o) => o.failed)).toEqual([{ pageId: page, code: 'page_in_use' }]);
    expect(uses()).toEqual(MESSENGER);
    expect(await sql("SELECT 1 FROM messenger_pages WHERE page_id=$1 AND status='active'", [page])).toHaveLength(1);
  });

  it('a workspace that takes the Page after the check wins at the unique key; its fields stay', async () => {
    meta.onWrite = async () => {
      meta.onWrite = null;
      await sql("INSERT INTO messenger_pages(account_id,page_id,page_token_enc) VALUES($1,$2,'enc')", [pair.b.accountId, page]);
    };
    expect((await connect(pair.a)).failed).toEqual([{ pageId: page, code: 'page_in_use' }]);
    expect(await row(pair.a)).toBeUndefined();
    expect(uses()).toEqual(MESSENGER);
  });

  it('keeps to the plan: no feature, no room; a Page that is live is never refused for room', async () => {
    const plan = (features: object, limits: object) => sql(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
      VALUES($1,$2,$3,'test','ops@bodhinox.test') ON CONFLICT (account_id) DO UPDATE SET features=EXCLUDED.features, limits=EXCLUDED.limits`, [pair.a.accountId, features, limits]);
    await sql("UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL WHERE account_id=$1", [pair.a.accountId]);
    const second = digits();
    meta.pages.push({ id: second });
    try {
      await plan({ messenger: true }, { messenger_pages: 1 });
      expect(await connect(pair.a, [page, second])).toMatchObject({ connected: [{ pageId: page }], failed: [{ pageId: second, code: 'plan_limit' }] });
      expect(meta.fields.has(second)).toBe(false);
      expect((await connect(pair.a)).failed).toEqual([]);
      // The last room goes while Meta is asked: the save is refused under the lock, and the Page gives its fields up again.
      await disconnectPage(actor(pair.a), (await row(pair.a)).id);
      meta.onWrite = async () => {
        meta.onWrite = null;
        await sql("INSERT INTO messenger_pages(account_id,page_id,page_token_enc) VALUES($1,$2,'enc')", [pair.a.accountId, digits()]);
      };
      expect((await connect(pair.a, [second])).failed).toEqual([{ pageId: second, code: 'plan_limit' }]);
      expect([meta.fields.has(second), await row(pair.a, second)]).toEqual([false, undefined]);

      const pick = await signIn(pair.a);
      await plan({ messenger: false }, {});
      expect((await connectPages(actor(pair.a), { pickCookie: pick, pageIds: [page] })).failed).toEqual([{ pageId: page, code: 'plan_limit' }]);
      expect(await code(startLogin(actor(pair.a)))).toBe('plan_limit');
    } finally {
      await sql('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [pair.a.accountId]);
    }
  });

  it('disconnects, keeping the row and its chats, and a reconnect uses the same row', async () => {
    await connect(pair.a);
    const { id } = await row(pair.a);
    const [contact] = await sql<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha') RETURNING id", [pair.a.accountId, pair.a.users.admin.userId]);
    await sql("INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id) VALUES($1,$2,$3,'messenger',$4)", [pair.a.accountId, pair.a.users.admin.userId, contact.id, id]);
    meta.fields.set(page, [...MESSENGER, 'leadgen']); // Lead forms of a workspace whose connection has ended.
    expect(await disconnectPage(actor(pair.a), id)).toMatchObject({ id, status: 'disconnected', missingPermissions: [] });
    expect(await row(pair.a)).toMatchObject({ id, page_token_enc: null });
    expect(uses()).toBeUndefined();
    expect(await audits(pair.a, 'messenger.disconnect')).toHaveLength(1);
    await disconnectPage(actor(pair.a), id); // Again: nothing to end.
    expect(await audits(pair.a, 'messenger.disconnect')).toHaveLength(1);
    expect(await checkPage(actor(pair.a), id)).toMatchObject({ status: 'disconnected' });

    expect((await connect(pair.a)).connected).toEqual([{ id, pageId: page }]);
    expect(await row(pair.a)).toMatchObject({ id, status: 'active', disconnected_at: null });
    expect(await sql('SELECT 1 FROM conversations WHERE messenger_page_id=$1', [id])).toHaveLength(1);
  });

  it("a refused or failed Meta write leaves the old connection as it was; a dead token never keeps a Page connected", async () => {
    await connect(pair.a);
    const before = await row(pair.a);
    for (const [refuse, answer] of [[{ code: 200, status: 403 }, 'messenger_permission_missing'], [{ code: 2, status: 500 }, 'meta_error'],
      [{ code: 190, status: 400 }, 'messenger_token_invalid'], [{ code: 4, status: 400 }, 'rate_limited']] as const) {
      meta.refuse = refuse;
      expect((await connect(pair.a)).failed).toEqual([{ pageId: page, code: answer }]);
      expect(await row(pair.a)).toEqual(before);
    }
    expect(uses()).toEqual(MESSENGER);
    // A Page that was free is not saved either.
    const free = digits();
    meta.pages.push({ id: free });
    await connect(pair.a, [free]);
    expect(await row(pair.a, free)).toBeUndefined();
    expect((await disconnectPage(actor(pair.a), before.id)).status).toBe('disconnected');
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/EAAG|text about/);
  });

  it('a Page whose tasks Meta leaves out counts as lacking both: shown, not connectable, Meta not asked', async () => {
    meta.pages = [{ id: page, tasks: null }];
    const pick = await signIn(pair.a);
    expect(await listChoices(actor(pair.a), pick)).toEqual([{ pageId: page, name: `Shop ${page}`, connectable: false, missingTasks: ['MESSAGING', 'MODERATE'] }]);
    expect(await connectPages(actor(pair.a), { pickCookie: pick, pageIds: [page] })).toEqual({ connected: [], failed: [{ pageId: page, code: 'messenger_permission_missing' }] });
    expect([meta.tokens, await row(pair.a)]).toEqual([[], undefined]);
  });

  it('a Page that is stored is reported as connected, though the transaction that held its lock ended badly', async () => {
    const real = getWorkerPrisma(), run = real.$transaction.bind(real) as (work: unknown, options?: { timeout?: number }) => Promise<unknown>;
    // Only the lock's transaction has two minutes.
    const spy = vi.spyOn(real, '$transaction').mockImplementation((async (work: unknown, options?: { timeout?: number }) => {
      const result = await run(work, options);
      if (options?.timeout === 120_000) throw new Error('Transaction already closed');
      return result;
    }) as never);
    try {
      const outcome = await connect(pair.a);
      expect(spy.mock.calls.some(([, options]) => (options as { timeout?: number } | undefined)?.timeout === 120_000)).toBe(true);
      expect(outcome).toEqual({ connected: [{ id: (await row(pair.a)).id, pageId: page }], failed: [] });
    } finally { spy.mockRestore(); }
    expect([(await row(pair.a)).status, uses()]).toEqual(['active', MESSENGER]);
  });

  it('needs the permissions and the tasks MESSAGING and MODERATE, and only takes Pages the sign-in shared', async () => {
    const other = digits();
    meta.pages = [{ id: page, tasks: ['MESSAGING', 'ADVERTISE'] }];
    const pick = await signIn(pair.a);
    expect(await listChoices(actor(pair.a), pick)).toEqual([{ pageId: page, name: `Shop ${page}`, connectable: false, missingTasks: ['MODERATE'] }]);
    expect((await connectPages(actor(pair.a), { pickCookie: pick, pageIds: [page, other] })).failed)
      .toEqual([{ pageId: page, code: 'messenger_permission_missing' }, { pageId: other, code: 'not_found' }]);
    meta.scopes = ['pages_show_list', 'pages_messaging'];
    expect(await code(signIn(pair.a))).toBe('messenger_permission_missing');
    // The sealed sign-in is this admin's in this workspace, for this flow; an agent never gets that far.
    expect(await code(listChoices(actor(pair.b), pick))).toBe('state_mismatch');
    const instagram = sealInstagramPick({ accountId: pair.a.accountId, userId: pair.a.users.admin.userId, expiresAt: Date.now() + 60_000, userToken: 'x', scopes: [] });
    for (const cookie of [instagram, `${pick.slice(0, -2)}00`, null]) expect(await code(listChoices(actor(pair.a), cookie))).toBe('state_mismatch');
    for (const work of [startLogin(actor(pair.a, 'agent')), listChoices(actor(pair.a, 'agent'), pick), checkPage(actor(pair.a, 'agent'), other), disconnectPage(actor(pair.a, 'agent'), other)])
      expect(await code(work)).toBe('forbidden');
  });

  it('checks a Page: broken token, missing permission, another Page, well again; no answer changes nothing', async () => {
    await connect(pair.a);
    const { id } = await row(pair.a);
    const check = async (facts: Record<string, unknown>) => { meta.page = facts; return checkPage(actor(pair.a), id); };
    expect(await check({ is_valid: false, error: { code: 190, subcode: 460 } })).toMatchObject({ status: 'token_invalid', lastErrorCode: '190:460' });
    expect(await check({ scopes: ['pages_show_list', 'pages_manage_metadata'] })).toMatchObject({ status: 'permission_missing', missingPermissions: ['pages_messaging'], lastErrorCode: null });
    expect(await check({ profile_id: '1' })).toMatchObject({ status: 'token_invalid' });
    expect(await check({ profile_id: page })).toMatchObject({ status: 'active', missingPermissions: [] });
    meta.page = { is_valid: 'maybe' };
    expect(await code(checkPage(actor(pair.a), id))).toBe('meta_error');
    expect((await row(pair.a)).status).toBe('active');
  });
});
