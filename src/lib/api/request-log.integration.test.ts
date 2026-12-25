// v1.3-o on PostgreSQL: one api_request_log row per call through the real wrapped /api/v1/me and contacts handlers,
// admins of the workspace only, and nothing while the switch is off.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { generateApiKey } from '@/lib/api-keys/keys';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { sweepApiRequestLog } from '@/lib/jobs/data-retention';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { flushApiRequestLog, listApiRequestLog } from './request-log';

const databases = fixtureDatabaseUrls();

describe.skipIf(!databases)('[TEN-01] API request log', () => {
  let a: TenantFixture, b: TenantFixture;
  const q = (sql: string, params: unknown[] = []) => fixtureOwnerPool().query(sql, params);
  const rowsOf = async (t: TenantFixture) => (await q('SELECT * FROM api_request_log WHERE account_id=$1 ORDER BY created_at, id', [t.accountId])).rows;
  const me = async (key: string) => {
    const { GET } = await import('@/app/api/v1/me/route');
    const response = await GET(apiKeyRequest(key, 'GET', '/api/v1/me?phone=919999900000'));
    await flushApiRequestLog();
    return response;
  };
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'apilog' })); }, 60000);
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);
  beforeEach(async () => {
    vi.stubEnv('API_LOGS_ENABLED', 'true');
    await q('DELETE FROM api_request_log WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('writes one row per call, named by its X-Request-Id, with no content, address or phone number', async () => {
    const response = await me(a.apiKey);
    expect(response.status).toBe(200);
    const rows = await rowsOf(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: response.headers.get('X-Request-Id'), method: 'GET', route: '/api/v1/me', status: 200 });
    expect(rows[0].duration_ms).toBeGreaterThanOrEqual(0);
    expect(Object.keys(rows[0]).sort()).toEqual(['account_id', 'api_key_id', 'created_at', 'duration_ms', 'id', 'method', 'route', 'status']);
    expect(await rowsOf(b)).toEqual([]);
  }, 60000);

  it('logs a 403 and a 429 with their key, an unknown key not at all, and nothing while off', async () => {
    const key = generateApiKey();
    const keyId = (await q(`INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,'no scopes',$3,$4,'{}') RETURNING id::text AS id`,
      [a.accountId, a.users.owner.userId, key.prefix, key.hash])).rows[0].id;
    const { GET } = await import('@/app/api/v1/contacts/route');
    expect((await GET(apiKeyRequest(key.plaintext, 'GET', '/api/v1/contacts'))).status).toBe(403);
    await flushApiRequestLog();
    for (let i = 1; i < RATE_LIMITS.publicApi.limit; i++) await GET(apiKeyRequest(key.plaintext, 'GET', '/api/v1/contacts'));
    await flushApiRequestLog();
    await q('DELETE FROM api_request_log WHERE account_id=$1 AND status=403 AND id NOT IN (SELECT id FROM api_request_log WHERE account_id=$1 LIMIT 1)', [a.accountId]);
    // A client that keeps retrying past its limit adds one row a minute, not one per call.
    for (let i = 0; i < 3; i++) expect((await me(key.plaintext)).status).toBe(429);
    expect((await rowsOf(a)).map((r) => [r.api_key_id, r.route, r.status])).toEqual([[keyId, '/api/v1/contacts', 403], [keyId, '/api/v1/me', 429]]);

    const unknown = await me(generateApiKey().plaintext);
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get('X-Request-Id')).toBeTruthy();
    vi.stubEnv('API_LOGS_ENABLED', '');
    const off = await me(a.apiKey);
    expect(off.headers.has('X-Request-Id')).toBe(false);
    expect(await rowsOf(a)).toHaveLength(2);
  }, 120000);

  it('is read by admins and owners of the workspace only, and written by the worker only', async () => {
    await me(a.apiKey);
    await me(b.apiKey);
    const [bRow] = await rowsOf(b);
    const own = await listApiRequestLog(a.users.admin.context);
    expect(own.entries).toHaveLength(1);
    expect(own.entries[0]).toMatchObject({ route: '/api/v1/me', status: 200, key_name: expect.any(String) });
    expect((await listApiRequestLog(a.users.admin.context, { keyId: bRow.api_key_id })).entries).toEqual([]);
    expect((await listApiRequestLog(a.users.agent.context)).entries).toEqual([]);
    await expect(withTenant(a.users.owner.context, (tx) => tx.$executeRaw`INSERT INTO api_request_log(account_id,api_key_id,method,route,status,duration_ms)
      VALUES(${a.accountId}::uuid,${randomUUID()}::uuid,'GET','/api/v1/me',200,1)`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(a.users.owner.context, (tx) => tx.$executeRaw`DELETE FROM api_request_log`)).rejects.toThrow(/permission denied/);
  }, 60000);

  it('pages through every row once (microseconds and ties included), filters errors, and keeps the newest rows over the cap', async () => {
    const seed = (t: TenantFixture, n: number) => q(`INSERT INTO api_request_log(account_id,api_key_id,method,route,status,duration_ms,created_at)
      SELECT $1,$2,'GET','/api/v1/me',CASE WHEN g % 10 = 0 THEN 500 ELSE 200 END,g,now() - interval '1 hour' + make_interval(secs => (g/3) * 0.000001) FROM generate_series(1,$3::int) g`,
    [t.accountId, randomUUID(), n]);
    await seed(a, 120);
    await seed(b, 3);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof listApiRequestLog>> = await listApiRequestLog(a.users.admin.context, { cursor });
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.next_cursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect([pages, seen.length, new Set(seen).size]).toEqual([3, 120, 120]);
    const errors = await listApiRequestLog(a.users.admin.context, { errorsOnly: true });
    expect([errors.entries.length, errors.next_cursor]).toEqual([12, null]);
    // Deleted key: no name. A malformed cursor is the first page.
    expect(errors.entries[0].key_name).toBeNull();
    for (const bad of ['nope', Buffer.from(`2027-13-45 99:99:99|${randomUUID()}`).toString('base64url')])
      expect((await listApiRequestLog(a.users.admin.context, { cursor: bad })).entries[0].id).toBe(seen[0]);

    await q("UPDATE api_request_log SET created_at=now()-interval '31 days' WHERE id=$1", [seen[0]]);
    // One row by age, 109 over the cap: more than the 20 batches of 5 the other retention steps stop at.
    expect(await sweepApiRequestLog(a.accountId, 10, 5)).toBe(110);
    expect((await listApiRequestLog(a.users.admin.context)).entries.map((e) => e.id)).toEqual(seen.slice(1, 11));
    expect(await rowsOf(b)).toHaveLength(3);
  }, 60000);
});
