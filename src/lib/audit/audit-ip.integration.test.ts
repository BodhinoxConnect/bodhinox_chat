// v1.4-o on PostgreSQL with the constrained roles: how the IP reaches an audit row, that a pooled
// connection never keeps it, who can read, filter and clear it, and the 180-day clean-up.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const next = vi.hoisted(() => ({ headers: vi.fn(async () => new Headers({ 'x-real-ip': '203.0.113.77', cookie: 'bnx_access=x' })) }));
vi.mock('next/headers', () => ({ headers: next.headers, cookies: vi.fn() }));
process.env.DB_POOL_SIZE = '1'; // One connection per role: a leaked setting would show up in the next transaction.

import { disconnectDatabases, getAuthPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { exportAuditLogCsv, listAuditLog } from './audit-log';

const X = '203.0.113.9', Y = '2001:db8::1';

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-o] audit log IP on a real database', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const insert = (ctx: TenantContext, resource: string, db?: Parameters<typeof withTenant>[2]) => withTenant(ctx, (tx) =>
    tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id) VALUES(${ctx.accountId}::uuid,${ctx.userId ?? null}::uuid,'team.created',${resource})`, db);
  const ipOf = async (resource: string): Promise<string | null> => {
    const { rows } = await fixtureOwnerPool().query('SELECT host(ip) AS ip FROM audit_logs WHERE resource_id=$1', [resource]);
    expect(rows).toHaveLength(1);
    return rows[0].ip;
  };
  const tag = () => `ip-${randomUUID()}`;

  beforeAll(async () => { t = await createTenantPair({ label: 'auditip' }); }, 120_000);
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (t) await cleanupTenants([t.a.accountId, t.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('an INSERT that does not name ip stores the address of its transaction, and the next one on the connection does not', async () => {
    for (let i = 0; i < 10; i++) {
      const withIp = tag(), without = tag();
      await insert({ ...t.a.context, clientIp: X }, withIp);
      await insert({ ...t.a.context, clientIp: null }, without);
      expect(await ipOf(withIp)).toBe(X);
      expect(await ipOf(without)).toBeNull();
    }
  });

  it('a signed-in member’s request fills it; a scope without a user never does, even inside a request', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const member = tag(), system = tag(), worker = tag();
    await insert(t.a.context, member);
    next.headers.mockClear();
    await insert({ accountId: t.a.accountId, role: 'owner' }, system);
    await insert({ accountId: t.a.accountId, role: 'owner' }, worker, getWorkerPrisma());
    expect(next.headers).not.toHaveBeenCalled();
    expect(await ipOf(member)).toBe('203.0.113.77');
    expect(await ipOf(system)).toBeNull();
    expect(await ipOf(worker)).toBeNull();
  });

  it('an action filter is a literal prefix: %, _ and \\ in it match only themselves', async () => {
    const resource = tag();
    await insert(t.a.context, resource);
    const found = async (action: string) => (await listAuditLog(t.a.context, { action, q: resource, limit: 50 })).entries.length;
    expect(await found('team.')).toBe(1);
    for (const action of ['te%.', 'tea_.', 'te\\am.']) expect(await found(action), action).toBe(0);
  });

  it('the worker process (no Next runtime) stores none even for a member', async () => {
    vi.stubEnv('NEXT_RUNTIME', '');
    const row = tag();
    await insert(t.a.context, row, getWorkerPrisma());
    expect(await ipOf(row)).toBeNull();
  });

  it('a malformed setting never fails the write', async () => {
    const row = tag();
    await withTenant(t.a.context, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.client_ip','not an address',true)`;
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,action,resource_id) VALUES(${t.a.accountId}::uuid,'team.created',${row})`;
    });
    expect(await ipOf(row)).toBeNull();
  });

  it('filters by exact address inside the caller’s workspace only; agents read nothing', async () => {
    const aRow = tag(), aOther = tag(), bShared = tag(), bOnly = tag();
    await insert({ ...t.a.context, clientIp: '198.51.100.1' }, aRow);
    await insert({ ...t.a.context, clientIp: Y }, aOther);
    await insert({ ...t.b.context, clientIp: '198.51.100.1' }, bShared);
    await insert({ ...t.b.context, clientIp: '198.51.100.2' }, bOnly);
    const list = async (ctx: TenantContext, ip: string) => (await listAuditLog(ctx, { ip, limit: 50 })).entries.map((e) => [e.resource_id, e.ip]);
    expect(await list(t.a.users.admin.context, '198.51.100.1')).toEqual([[aRow, '198.51.100.1']]);
    expect(await list(t.a.users.admin.context, Y)).toEqual([[aOther, Y]]);
    expect(await list(t.a.users.admin.context, '198.51.100.2')).toEqual([]);
    expect(await list(t.a.users.agent.context, '198.51.100.1')).toEqual([]);
    const { csv, rows } = await exportAuditLogCsv(t.a.users.admin.context, { ip: '198.51.100.1' });
    expect(rows).toBe(1);
    const lines = csv.trim().split('\r\n');
    expect(lines[0].endsWith(',"ip"')).toBe(true);
    expect(lines[1].endsWith(',"198.51.100.1"')).toBe(true);
    const { rows: audit } = await fixtureOwnerPool().query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='audit_log.exported'", [t.a.accountId]);
    expect(audit[0].metadata).toMatchObject({ rows: 1, ip_filter: true });
    expect(JSON.stringify(audit[0].metadata)).not.toContain('198.51');
  });

  it('only the worker can clear an ip, only to null, only in its own workspace', async () => {
    const row = tag(), foreign = tag();
    await insert({ ...t.a.context, clientIp: X }, row);
    await insert({ ...t.b.context, clientIp: X }, foreign);
    const scope = { accountId: t.a.accountId, role: 'owner' } as const;
    await expect(withTenant(t.a.context, (tx) => tx.$executeRaw`UPDATE audit_logs SET ip=NULL WHERE resource_id=${row}`)).rejects.toThrow(/permission denied/);
    await expect(getAuthPrisma().$executeRaw`UPDATE audit_logs SET ip=NULL`).rejects.toThrow(/permission denied/);
    const worker = getWorkerPrisma();
    await expect(withTenant(scope, (tx) => tx.$executeRaw`UPDATE audit_logs SET ip='192.0.2.1'::inet WHERE resource_id=${row}`, worker)).rejects.toThrow(/row-level security/);
    await expect(withTenant(scope, (tx) => tx.$executeRaw`UPDATE audit_logs SET action='x' WHERE resource_id=${row}`, worker)).rejects.toThrow(/permission denied/);
    expect(await withTenant(scope, (tx) => tx.$executeRaw`UPDATE audit_logs SET ip=NULL WHERE resource_id=${foreign}`, worker)).toBe(0);
    expect(await ipOf(foreign)).toBe(X);
    expect(await ipOf(row)).toBe(X);
  });

  it('the hourly sweep clears addresses older than 180 days and keeps every row', async () => {
    const old = tag(), recent = tag();
    await insert({ ...t.a.context, clientIp: X }, old);
    await insert({ ...t.a.context, clientIp: X }, recent);
    await fixtureOwnerPool().query("UPDATE audit_logs SET created_at=now()-interval '181 days' WHERE resource_id=$1", [old]);
    await fixtureOwnerPool().query("UPDATE audit_logs SET created_at=now()-interval '179 days' WHERE resource_id=$1", [recent]);
    expect((await runDataRetentionSweep()).auditIps).toBeGreaterThanOrEqual(1);
    expect(await ipOf(old)).toBeNull();
    expect(await ipOf(recent)).toBe(X);
  });

  it('a row without a workspace never holds an ip: at insert, and once its workspace is deleted', async () => {
    const orphan = tag(), kept = tag();
    await getAuthPrisma().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.client_ip',${X},true)`;
      await tx.$executeRaw`INSERT INTO audit_logs(action,resource_id) VALUES('auth.email_changed',${orphan})`;
    });
    expect(await ipOf(orphan)).toBeNull();
    const accountId = randomUUID();
    const pool = fixtureOwnerPool();
    await pool.query('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3)', [accountId, 'Short lived', t.a.context.userId]);
    await insert({ accountId, userId: t.a.context.userId, role: 'owner', clientIp: X }, kept);
    expect(await ipOf(kept)).toBe(X);
    await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
    const { rows } = await pool.query('SELECT account_id, ip FROM audit_logs WHERE resource_id=$1', [kept]);
    expect(rows).toEqual([{ account_id: null, ip: null }]);
    await pool.query('DELETE FROM audit_logs WHERE resource_id = ANY($1)', [[orphan, kept]]);
  });
});
