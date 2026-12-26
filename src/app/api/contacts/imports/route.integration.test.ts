// Real-database proof for the import history (S8): each batch number counts once and with its rows, a run belongs to one
// member of one workspace, the list holds counts only, and an import without importId leaves no trace.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ctx: { accountId: '', userId: '', role: 'agent' as 'agent' | 'viewer' | 'owner' } }));
vi.mock('@/lib/auth/account', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/account')>();
  return {
    ...real,
    getCurrentAccount: async () => h.ctx,
    requireRole: async () => {
      if (h.ctx.role === 'viewer') throw new real.ForbiddenError('no');
      return h.ctx;
    },
  };
});

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import type { ImportRun } from '@/lib/contacts/import-runs';
import { POST } from '../import/route';
import { GET } from './route';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID();
const agent = randomUUID(), other = randomUUID(), masked = randomUUID(), viewer = randomUUID(), outsider = randomUUID();
let db: pg.Client;
let next = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const as = (userId: string, role: 'agent' | 'viewer' | 'owner' = 'agent', accountId = A) => { h.ctx = { accountId, userId, role }; };
/** `n` numbers nobody has yet. */
const fresh = (n: number) => Array.from({ length: n }, () => ({ phone: `9198${String(++next).padStart(8, '0')}` }));
const send = async (body: object) => {
  const res = await POST(new Request('http://localhost/api/contacts/import', { method: 'POST', body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const list = async (query = '') => {
  const res = await GET(new Request(`http://localhost/api/contacts/imports${query}`));
  expect(res.status).toBe(200);
  return (await res.json()) as { imports: ImportRun[]; total: number };
};

describe.skipIf(!ownerUrl || !appUrl)('import history on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    const users = [agent, other, masked, viewer, outsider];
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Runs', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Runs A',$2),($3,'Runs B',$4)", [A, agent, B, outsider]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES
      ($1,$2,'agent',false),($1,$3,'agent',false),($1,$4,'agent',true),($1,$5,'viewer',false),($6,$7,'owner',false)`, [A, agent, other, masked, viewer, B, outsider]);
    await q("INSERT INTO profiles(user_id,account_id,full_name,email,account_role) VALUES($1,$2,'Asha Rao',$3,'agent') ON CONFLICT (user_id) DO UPDATE SET full_name='Asha Rao'", [agent, A, `${agent}@example.invalid`]);
  });
  beforeEach(async () => {
    await q('DELETE FROM contact_import_runs WHERE account_id = ANY($1::uuid[])', [[A, B]]);
    as(agent);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[agent, other, masked, viewer, outsider]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('adds batches up, counts a repeated batch once and answers it as today', async () => {
    const importId = randomUUID(), first = fresh(3);
    const run = { importId, fileName: 'C:\\files\\march.csv', totalRows: 5, source: 'csv' };
    const one = await send({ rows: first, batch: 1, ...run });
    expect(one).toEqual({ status: 200, body: { imported: 3, updated: 0, skipped: 0, tagsAssigned: 0, fieldsSet: 0, fieldsRejected: 0, listed: 0 } });
    expect((await list()).imports[0]).toEqual({
      id: expect.any(String), created_at: expect.any(String), finished_at: null, created_by: { id: agent, name: 'Asha Rao' },
      source: 'csv', file_name: 'march.csv', total: 5, imported: 3, updated: 0, skipped: 0, failed: 0, status: 'running',
    });

    // The answer was lost and the phone sends it again.
    expect((await send({ rows: first, batch: 1, ...run })).body).toEqual({ ...one.body, imported: 0, skipped: 3 });
    expect((await list()).imports[0]).toMatchObject({ imported: 3, skipped: 0 });

    // The last batch: one changed contact and one new one.
    const [person] = first;
    expect((await send({ rows: [{ ...person, name: 'Named' }, ...fresh(1)], updateExisting: true, batch: 2, ...run })).body).toMatchObject({ imported: 1, updated: 1 });
    const done = await list();
    expect(done.total).toBe(1);
    expect(done.imports[0]).toMatchObject({ imported: 4, updated: 1, skipped: 0, failed: 0, status: 'finished', finished_at: expect.any(String) });
  });

  it('counts two copies of one batch at the same time once', async () => {
    const importId = randomUUID(), rows = fresh(20);
    const both = await Promise.all([1, 2].map(() => send({ rows, importId, batch: 1, totalRows: 40 })));
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    const [run] = (await list()).imports;
    expect(run.imported + run.skipped).toBe(20);
  });

  it('imports a batch that arrives after a later one, and leaves its rows out of the counts', async () => {
    const importId = randomUUID(), early = fresh(3);
    await send({ rows: fresh(2), importId, batch: 2, totalRows: 5 });
    expect((await send({ rows: early, importId, batch: 1, totalRows: 5 })).body).toMatchObject({ imported: 3 });
    expect((await q('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1 AND phone_normalized = ANY($2)', [A, early.map((r) => r.phone)]))[0].n).toBe(3);
    expect((await list()).imports).toEqual([expect.objectContaining({ total: 5, imported: 2, status: 'running' })]);
    // The next one counts again.
    await send({ rows: fresh(1), importId, batch: 3, totalRows: 5 });
    expect((await list()).imports[0]).toMatchObject({ imported: 3, skipped: 0 });
  });

  it('counts nothing when the batch is refused, and says incomplete once the run went quiet', async () => {
    const importId = randomUUID();
    // The list does not exist here, so the whole batch is undone.
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true');
    expect((await send({ rows: fresh(2), importId, batch: 1, totalRows: 4, listId: randomUUID() })).status).toBe(404);
    vi.unstubAllEnvs();
    expect((await list()).imports).toEqual([]);
    // The person leaves that group out and goes on with the next one, which is the last.
    await send({ rows: fresh(2), importId, batch: 2, totalRows: 4 });
    expect((await list()).imports[0]).toMatchObject({ imported: 2, failed: 0, status: 'running' });
    await q("UPDATE contact_import_runs SET last_batch_at = now() - interval '11 minutes' WHERE account_id=$1", [A]);
    expect((await list()).imports[0]).toMatchObject({ total: 4, imported: 2, failed: 2, status: 'incomplete', finished_at: null });
  });

  it("never adds to another member's or another workspace's run, and lists only this workspace", async () => {
    const importId = randomUUID();
    await send({ rows: fresh(3), importId, batch: 1, totalRows: 3 });
    as(other);
    await send({ rows: fresh(1), importId, batch: 2, totalRows: 1 });
    as(outsider, 'owner', B);
    await send({ rows: fresh(2), importId, batch: 3, totalRows: 2 });
    const foreign = await list();
    expect(foreign.total).toBe(1);
    expect(foreign.imports[0]).toMatchObject({ imported: 2, created_by: { id: outsider } });
    as(viewer, 'viewer');
    const page = await list('?offset=0&limit=50');
    expect(page.total).toBe(2);
    expect(page.imports.map((r) => [r.created_by.id, r.imported])).toEqual([[other, 1], [agent, 3]]);
    expect((await list('?offset=1&limit=1')).imports.map((r) => r.created_by.id)).toEqual([agent]);
    // Not even with raw SQL as the app: another member's run cannot be changed, nor one made in their name.
    const scope = { accountId: A, userId: other, role: 'agent' as const };
    expect(await withTenant(scope, (tx) => tx.$executeRaw`UPDATE contact_import_runs SET imported=99 WHERE created_by=${agent}::uuid`)).toBe(0);
    await expect(withTenant(scope, (tx) => tx.$executeRaw`INSERT INTO contact_import_runs(account_id,created_by,client_import_id,source)
      VALUES(${A}::uuid,${agent}::uuid,${randomUUID()}::uuid,'csv')`)).rejects.toThrow(/row-level security/);
  });

  it('shows a masked member counts, and no number in the name of a file', async () => {
    const names = ['919876543210.csv', 'contacts_919876543210.csv', '919876543210_march.csv', 'leads98765432100.csv', '+91 98765-43210.csv', 'march 2026.csv'];
    for (const fileName of names) await send({ rows: fresh(1), importId: randomUUID(), batch: 1, fileName, totalRows: 1 });
    expect((await list()).imports.map((run) => run.file_name).reverse()).toEqual(names);
    as(masked);
    const runs = (await list()).imports.reverse();
    expect(runs.map((run) => run.imported)).toEqual(names.map(() => 1));
    for (const run of runs.slice(0, 5)) expect(run.file_name).not.toMatch(/\d(?:\D{0,2}\d){5}/);
    expect(runs[1].file_name).toMatch(/^contacts_.*\.csv$/);
    expect(runs[5].file_name).toBe('march 2026.csv');
    // They still cannot import.
    expect((await send({ rows: fresh(1), importId: randomUUID(), batch: 1 })).status).toBe(403);
  });

  it('keeps nothing without importId, and refuses a run without its batch number', async () => {
    expect((await send({ rows: fresh(1) })).status).toBe(200);
    expect((await send({ rows: fresh(1), importId: randomUUID() })).status).toBe(400);
    expect((await send({ rows: fresh(1), batch: 1 })).status).toBe(400);
    expect((await send({ rows: fresh(1), importId: randomUUID(), batch: 1, source: 'other' })).status).toBe(400);
    expect(await list()).toEqual({ imports: [], total: 0 });
  });
});
