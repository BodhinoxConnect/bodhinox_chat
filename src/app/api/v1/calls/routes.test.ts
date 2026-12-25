// v2.0-g public call routes with the key store and the database libraries mocked: the switches (404 before the key is
// read), 401, scopes, filters, the required Idempotency-Key, the strict body, refusals before any intent, rate limit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  scopes: [] as string[], find: vi.fn(), query: vi.fn(), ask: vi.fn(), block: null as string | null, spent: '',
}));
vi.mock('@/lib/api-keys/store', () => ({
  findActiveKeyByHash: h.find, keyAccountState: async () => ({ creatorLimited: false, apiAccess: true }), touchLastUsed: () => {},
}));
vi.mock('@/lib/api-keys/keys', () => ({ hashApiKey: (key: string) => key, looksLikeApiKey: (key: string) => key.startsWith('wacrm_live_') }));
vi.mock('@/lib/flows/admin-client', () => ({ databaseAdmin: () => ({}) }));
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { publicApi: {} },
  checkRateLimit: async (key: string) => ({ success: !h.spent || !key.startsWith(h.spent), limit: 1, remaining: 0, reset: Date.now() }),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (ctx: unknown, work: (tx: unknown) => unknown) => work({ $queryRaw: (sql: unknown) => h.query(ctx, sql) }) }));
vi.mock('@/lib/platform/lifecycle', () => ({ manualReplyBlock: async () => h.block }));
vi.mock('@/lib/api/v1/call-permissions', () => ({ requestCallPermissionViaApi: h.ask }));
vi.mock('@/lib/whatsapp/calling/permissions', () => ({ REQUEST_BODY_MAX: 1024 }));

import { GET as callGET } from './[id]/route';
import { GET as permissionsGET } from './permissions/route';
import { POST as askPOST } from './permissions/request/route';
import { GET as listGET } from './route';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', ID = '33333333-3333-4333-8333-333333333333';
const request = (query = '', init: RequestInit = {}, key: string | null = 'wacrm_live_x') => new Request(`http://localhost/api/v1/calls${query}`, {
  ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...init.headers as Record<string, string> },
});
const ask = (body: unknown = { conversation_id: ID, body: 'May we call?' }, idempotency: string | null = 'k-1', key?: null) => askPOST(request('', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: idempotency === null ? {} : { 'idempotency-key': idempotency },
}, key));
const reads: Record<string, (key?: null) => Promise<Response>> = {
  list: (key) => listGET(request('', {}, key)),
  one: (key) => callGET(request('', {}, key), { params: Promise.resolve({ id: ID }) }),
  permissions: (key) => permissionsGET(request('', {}, key)),
};
const codeOf = async (response: Response) => [response.status, (await response.json()).error?.code];

beforeEach(() => {
  vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_CALLING_OUTBOUND_ENABLED', 'true');
  Object.assign(h, { scopes: ['calls:read', 'calls:write'], block: null, spent: '' });
  h.find.mockReset().mockImplementation(async () => ({ id: 'key-1', account_id: ACCOUNT, created_by: null, scopes: h.scopes }));
  h.query.mockReset().mockResolvedValue([]);
  h.ask.mockReset().mockResolvedValue({ ok: true, sent: { event_id: 'e', message_id: 'm', conversation_id: ID, via: 'freeform' } });
});
afterEach(() => vi.unstubAllEnvs());

describe('public call routes', () => {
  it('answer 404 before the key is read while calling is off; asking also needs the outbound switch', async () => {
    vi.stubEnv('WHATSAPP_CALLING_OUTBOUND_ENABLED', '');
    expect((await ask()).status).toBe(404);
    expect(h.find).not.toHaveBeenCalled();
    // Permissions read as empty, without a query.
    const empty = await reads.permissions();
    expect([empty.status, await empty.json(), h.query.mock.calls.length]).toEqual([200, { data: [], meta: { next_cursor: null } }, 0]);
    h.find.mockClear();
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    vi.stubEnv('WHATSAPP_CALLING_OUTBOUND_ENABLED', 'true');
    for (const run of [...Object.values(reads), () => ask()]) expect((await run()).status).toBe(404);
    expect(h.find).not.toHaveBeenCalled();
  });

  it('need a key with the scope of the route', async () => {
    for (const run of Object.values(reads)) expect((await run(null)).status).toBe(401);
    expect((await ask(undefined, 'k', null)).status).toBe(401);
    h.scopes = ['calls:write', 'conversations:read'];
    for (const run of Object.values(reads)) expect((await run()).status).toBe(403);
    h.scopes = ['calls:read', 'messages:send'];
    expect((await ask()).status).toBe(403);
    expect([h.query.mock.calls.length, h.ask.mock.calls.length]).toEqual([0, 0]);
  });

  it('refuse an unusable filter and read in the key workspace only', async () => {
    for (const bad of ['direction=sideways', 'status=busy', 'contact_id=1', 'conversation_id=x', 'from=yesterday', 'to=2026-13-40'])
      expect(await codeOf(await listGET(request(`?${bad}`)))).toEqual([400, 'bad_request']);
    for (const bad of ['status=maybe', 'contact_id=1']) expect(await codeOf(await permissionsGET(request(`?${bad}`)))).toEqual([400, 'bad_request']);
    expect(h.query).not.toHaveBeenCalled();
    expect((await listGET(request(`?direction=inbound&status=missed&from=2026-12-01&to=2026-12-16T10:00:00%2B05:30&contact_id=${ID}`))).status).toBe(200);
    expect(h.query.mock.calls[0][0]).toMatchObject({ accountId: ACCOUNT });
    // A made-up cursor starts over, as every v1 list does.
    const forged = Buffer.from(JSON.stringify({ at: "2026-02-31T00:00:00.000000Z", id: ID })).toString('base64url');
    expect((await listGET(request(`?cursor=${forged}`))).status).toBe(200);
    expect((h.query.mock.calls[1][1] as { values: unknown[] }).values).not.toContain('2026-02-31T00:00:00.000000Z');
  });

  it('answer 404 for an unknown or malformed call id', async () => {
    expect(await codeOf(await reads.one())).toEqual([404, 'not_found']);
    expect((await callGET(request(), { params: Promise.resolve({ id: 'not-an-id' }) })).status).toBe(404);
    expect(h.query).toHaveBeenCalledTimes(1);
  });

  it('never answer with more than the listed fields', async () => {
    const at = new Date('2026-12-16T10:00:00Z');
    h.query.mockResolvedValue([{ id: ID, direction: 'inbound', status: 'completed', number_id: 'n', contact_id: 'c', conversation_id: 'v', answered_by: 'u',
      started_at: at, accepted_at: at, ended_at: null, duration_seconds: 4, has_recording: true, position: 'p', phone: '919000000001', meta_call_id: 'wacid.1', sdp_offer: 'v=0' }]);
    const body = await (await reads.one()).json();
    expect(body).toEqual({ data: { id: ID, direction: 'inbound', status: 'completed', number_id: 'n', contact_id: 'c', conversation_id: 'v',
      answered_by_user_id: 'u', started_at: at.toISOString(), answered_at: at.toISOString(), ended_at: null, duration_seconds: 4, has_recording: true } });
  });

  it('asking needs an Idempotency-Key and a strict, bounded body', async () => {
    expect(await codeOf(await ask(undefined, null))).toEqual([400, 'idempotency_key_required']);
    expect(await codeOf(await ask(undefined, 'has space'))).toEqual([400, 'bad_request']);
    for (const bad of ['{', {}, { conversation_id: 'x' }, { conversation_id: ID, phone: '1' }, { conversation_id: ID, body: ' ' }, { conversation_id: ID, body: 'x'.repeat(1025) }])
      expect(await codeOf(await ask(bad))).toEqual([400, 'bad_request']);
    expect((await ask({ conversation_id: ID, body: 'x'.repeat(20_000) })).status).toBe(413);
    expect(h.ask).not.toHaveBeenCalled();
    const ok = await ask();
    expect([ok.status, await ok.json()]).toEqual([201, { data: { event_id: 'e', message_id: 'm', conversation_id: ID, via: 'freeform' } }]);
    expect(h.ask).toHaveBeenCalledWith({ accountId: ACCOUNT, keyId: 'key-1', conversationId: ID, body: 'May we call?', idempotencyKey: 'k-1' });
  });

  it('refuses a demo or paused workspace and a spent limit before anything is recorded, and passes a refusal on', async () => {
    h.block = 'demo';
    expect(await codeOf(await ask())).toEqual([403, 'demo_workspace']);
    h.block = 'blocked';
    expect(await codeOf(await ask())).toEqual([403, 'workspace_manual_blocked']);
    h.block = null;
    h.spent = 'apikey-callperm:';
    expect(await codeOf(await ask())).toEqual([429, 'rate_limited']);
    expect(h.ask).not.toHaveBeenCalled();
    h.spent = '';
    h.ask.mockResolvedValue({ ok: false, code: 'limit_24h', status: 409, message: 'x' });
    expect(await codeOf(await ask())).toEqual([409, 'limit_24h']);
  });
});
