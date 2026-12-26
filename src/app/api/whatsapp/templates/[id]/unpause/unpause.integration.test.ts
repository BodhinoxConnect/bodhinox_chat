/// <reference types="vite/client" />
// Unpausing a template (backlog 70 a) on a real PostgreSQL: the route runs with the real session, membership, CSRF, right and
// rate limit code. Only the status Meta gives is saved, an unclear answer is said to be unclear, and a paused campaign stays
// paused. Meta is a stub: any other address fails the test.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { POST } from './route';

const seed = String(Date.now()).slice(-9);
const WABA_A = `61${seed}`, WABA_B = `62${seed}`, META_ID = `63${seed}`, NAME = `unpause_${seed}`;
type Answer = Response | Error | (() => Promise<Response>);
const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
const refusal = (message: string, status = 400) => Response.json({ error: { message, code: 100 } }, { status });

describe.skipIf(!fixtureDatabaseUrls())('unpausing a template (real database)', { timeout: 60_000 }, () => {
  let pair: TenantPair;
  let id: string;
  let campaignId: string;
  const calls: string[] = [];
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const ids = () => [pair.a.accountId, pair.b.accountId];
  const call = async (user: FixtureUser = pair.a.users.admin, options: Parameters<typeof signedRequest>[4] = {}, templateId = id) =>
    callRoute(POST, await signedRequest(user, 'POST', `/api/whatsapp/templates/${templateId}/unpause`, undefined, options), { id: templateId });
  const status = async () => (await q('SELECT status FROM message_templates WHERE id=$1', [id]))[0].status;
  const history = () => q('SELECT status, reason, source FROM template_status_events WHERE template_id=$1 ORDER BY created_at', [id]);
  const audits = () => q("SELECT user_id::text, action FROM audit_logs WHERE resource_id=$1", [id]);
  const syncs = () => q("SELECT tenant_id::text FROM jobs WHERE type='whatsapp.template_sync' AND tenant_id=ANY($1::uuid[])", [ids()]);
  const campaign = async () => (await q('SELECT status, pause_reason FROM broadcasts WHERE id=$1', [campaignId]))[0];
  const STILL = { status: 'paused', pause_reason: 'template_unavailable' };

  function meta(unpause: Answer, read: Answer) {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname.replace(/^\/v[\d.]+/, '')}`);
      if (url.host !== 'graph.facebook.com') throw new Error('Unexpected address');
      const answer = url.pathname.endsWith('/unpause') ? unpause : read;
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer() : answer;
    }));
  }
  const says = (value: string, rejected_reason = 'NONE') => Response.json({ id: META_ID, status: value, rejected_reason });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'unpause' });
    await q('UPDATE whatsapp_config SET waba_id=$2 WHERE account_id=$1', [pair.a.accountId, WABA_A]);
    await q('UPDATE whatsapp_config SET waba_id=$2 WHERE account_id=$1', [pair.b.accountId, WABA_B]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('TEMPLATE_UNPAUSE_ENABLED', 'true');
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', '');
    calls.length = 0;
    await q('DELETE FROM auth_rate_limits');
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [ids()]);
    await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [pair.a.accountId]);
    await q('DELETE FROM broadcasts WHERE account_id=$1 AND template_name=$2', [pair.a.accountId, NAME]);
    await q('DELETE FROM message_templates WHERE account_id=$1 AND name=$2', [pair.a.accountId, NAME]);
    const owner = pair.a.users.owner.userId;
    id = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,body_text,status,meta_template_id,waba_id)
      VALUES($1,$2,$3,'en_US','Marketing','Hi','PAUSED',$4,$5) RETURNING id::text`, [pair.a.accountId, owner, NAME, META_ID, WABA_A]))[0].id;
    campaignId = (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,total_recipients,pause_reason,paused_at)
      VALUES($1,$2,'Paused',$3,'en_US','paused',1,'template_unavailable',now()) RETURNING id::text`, [pair.a.accountId, owner, NAME]))[0].id;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants(ids());
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('asks Meta, saves the status Meta then gives, and leaves the campaign paused', async () => {
    meta(Response.json({ success: true }), says('APPROVED'));
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: 'active', status: 'APPROVED', meta_message: null });
    expect(calls).toEqual([`POST graph.facebook.com/${META_ID}/unpause`, `GET graph.facebook.com/${META_ID}`]);
    expect(await status()).toBe('APPROVED');
    expect(await history()).toEqual([{ status: 'APPROVED', reason: null, source: 'sync' }]);
    expect(await audits()).toEqual([{ user_id: pair.a.users.admin.userId, action: 'templates.unpause_requested' }]);
    expect(await campaign()).toEqual(STILL);
    expect(await q("SELECT 1 FROM jobs WHERE payload->>'broadcastId'=$1", [campaignId])).toEqual([]);
  });

  it('never writes approved on its own: Meta takes the request but still shows the pause', async () => {
    meta(Response.json({ success: true }), says('PAUSED'));
    expect(await (await call()).json()).toEqual({ result: 'paused', status: 'PAUSED', meta_message: null });
    expect(await status()).toBe('PAUSED');
    expect(await history()).toEqual([]);
    expect(await syncs()).toEqual([{ tenant_id: pair.a.accountId }]);
  });

  it.each([
    ['a timeout and no status', timeout(), timeout()],
    ['a timeout while Meta still shows the pause', timeout(), () => Promise.resolve(says('PAUSED'))],
    ['an error at Meta', () => Promise.resolve(refusal('Server error', 500)), () => Promise.resolve(says('PAUSED'))],
    ['a request taken and a status that cannot be read', () => Promise.resolve(Response.json({ success: true })), timeout()],
    ['a status the app does not know', () => Promise.resolve(Response.json({ success: true })), () => Promise.resolve(says('FLAGGED'))],
    ['an answer without a status', () => Promise.resolve(Response.json({ success: true })), () => Promise.resolve(Response.json({ id: META_ID }))],
  ] as [string, Answer, Answer][])('says it is unclear after %s, changes nothing and reads again later', async (_name, unpause, read) => {
    meta(unpause, read);
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: 'unclear', status: 'PAUSED', meta_message: null });
    expect(await status()).toBe('PAUSED');
    expect(await history()).toEqual([]);
    expect(await syncs()).toHaveLength(1);
    expect(await campaign()).toEqual(STILL);
  });

  it('believes the status after a timeout that worked', async () => {
    meta(timeout(), says('APPROVED'));
    expect(await (await call()).json()).toMatchObject({ result: 'active', status: 'APPROVED' });
  });

  it("shows Meta's refusal as plain text, and nothing of it in the logs", async () => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    meta(refusal('<b>Not now</b>'), says('PAUSED'));
    expect(await (await call()).json()).toEqual({ result: 'refused', status: 'PAUSED', meta_message: '<b>Not now</b>' });
    meta(refusal('Token expired', 401), refusal('Token expired', 401));
    expect(await (await call()).json()).toEqual({ result: 'refused', status: 'PAUSED', meta_message: 'Token expired' });
    expect(logs.flatMap((spy) => spy.mock.calls)).toEqual([]);
    logs.forEach((spy) => spy.mockRestore());
  });

  it('saves a template Meta disabled for good as disabled', async () => {
    meta(refusal('Disabled'), says('DISABLED'));
    expect(await (await call()).json()).toMatchObject({ result: 'changed', status: 'DISABLED' });
    expect(await status()).toBe('DISABLED');
  });

  it('does not overwrite a report that arrived during the call', async () => {
    meta(Response.json({ success: true }), async () => {
      await q("UPDATE message_templates SET status='DISABLED' WHERE id=$1", [id]);
      return says('APPROVED');
    });
    expect(await (await call()).json()).toMatchObject({ result: 'changed', status: 'DISABLED' });
    expect(await status()).toBe('DISABLED');
    expect(await history()).toEqual([]);
  });

  it('does not overwrite a pause that is newer than the one it asked about, and reads again later', async () => {
    meta(Response.json({ success: true }), async () => {
      await q("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [id]);
      await q("UPDATE message_templates SET status='PAUSED' WHERE id=$1", [id]);
      return says('APPROVED');
    });
    expect(await (await call()).json()).toEqual({ result: 'changed', status: 'PAUSED', meta_message: null });
    expect(await status()).toBe('PAUSED');
    expect(await history()).toEqual([]);
    expect(await syncs()).toHaveLength(1);
  });

  it('reads "ACTIVE", as Meta\'s page about pausing calls it, as approved', async () => {
    meta(Response.json({ success: true }), says('ACTIVE'));
    expect(await (await call()).json()).toEqual({ result: 'active', status: 'APPROVED', meta_message: null });
    expect(await history()).toEqual([{ status: 'APPROVED', reason: null, source: 'sync' }]);
  });

  it('saves a template deleted at Meta as disabled with that reason', async () => {
    meta(refusal('Gone'), says('DELETED'));
    expect(await (await call()).json()).toMatchObject({ result: 'changed', status: 'DISABLED' });
    expect(await history()).toEqual([{ status: 'DISABLED', reason: 'DELETED', source: 'sync' }]);
  });

  it('refuses everyone else before Meta is asked', async () => {
    meta(Response.json({ success: true }), says('APPROVED'));
    const { a, b } = pair;
    for (const user of [a.users.agent, a.users.viewer]) expect((await call(user)).status).toBe(403);
    expect((await call(b.users.owner)).status).toBe(404);
    expect([401, 403]).toContain((await call(a.users.admin, { omitCsrf: true })).status);
    expect([401, 403]).toContain((await call(a.users.admin, { origin: 'https://evil.example' })).status);
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'admin','templates.submit')", [a.accountId]);
    expect((await call()).status).toBe(403);
    vi.stubEnv('TEMPLATE_UNPAUSE_ENABLED', '');
    expect((await call(a.users.owner)).status).toBe(404);
    expect(calls).toEqual([]);
    expect(await status()).toBe('PAUSED');
    expect(await audits()).toEqual([]);
  });

  it('refuses a template that is not paused, a wrong id, and a sixth try within the hour', async () => {
    meta(Response.json({ success: true }), () => Promise.resolve(says('PAUSED')));
    expect((await call(undefined, {}, 'nonsense')).status).toBe(400);
    await q("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [id]);
    expect((await call()).status).toBe(409);
    expect(calls).toEqual([]);
    await q("UPDATE message_templates SET status='PAUSED' WHERE id=$1", [id]);
    meta(() => Promise.resolve(Response.json({ success: true })), () => Promise.resolve(says('PAUSED')));
    for (let i = 0; i < 4; i++) expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
    expect(calls).toHaveLength(8);
  });

  it('calls nobody in the dry run', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true');
    meta(Response.json({ success: true }), says('APPROVED'));
    expect(await (await call()).json()).toMatchObject({ result: 'unclear', status: 'PAUSED' });
    expect(calls).toEqual([]);
  });
});
