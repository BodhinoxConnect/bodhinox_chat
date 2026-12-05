// Console keyset paging on a real PostgreSQL: the platform audit trail and the subscribers list
// page by (created_at, id) with a lossless cursor, so 150 rows sharing one microsecond timestamp
// come back exactly once each, newest first, across pages; an older client's bare-time cursor
// re-includes that instant rather than skipping it. Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { platformAuditList } from './db';
import { listTenants, nextCursor, parsePageQuery } from './tenants';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const tag = randomUUID().slice(0, 8);
const AT = '2026-11-20T10:00:00.123456Z';
const N = 150;
const ownerUser = randomUUID();
const target = randomUUID();
const accounts = Array.from({ length: N }, () => randomUUID());
let owner: pg.Client;

/** Follows nextCursor through the page query parser, as the console does, until a short page. */
async function pageAll<T>(fetch: (query: NonNullable<ReturnType<typeof parsePageQuery>>) => Promise<{ rows: T[]; next: string | null }>) {
  const all: T[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 20; pages++) {
    const query = parsePageQuery(new URLSearchParams(cursor ? { cursor, limit: '40' } : { limit: '40' }));
    expect(query).not.toBeNull();
    const { rows, next } = await fetch(query!);
    all.push(...rows);
    if (!next) return all;
    cursor = next;
  }
  throw new Error('paging did not end');
}

describe.skipIf(!ownerUrl || !platformUrl)('Console keyset paging on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Keyset owner','test-only-hash')",
      [ownerUser, `${ownerUser}@example.invalid`]);
    await owner.query(`INSERT INTO accounts(id,name,owner_user_id,created_at)
      SELECT a, 'KS ' || $2 || ' ' || n, $3, $4::timestamptz FROM unnest($1::uuid[]) WITH ORDINALITY AS t(a, n)`, [accounts, tag, ownerUser, AT]);
    await owner.query(`INSERT INTO platform_audit_log(admin_email,action,target_account_id,reason,detail,created_at)
      SELECT 'ops@bodhinox.test', 'test.keyset', $1, 'keyset paging test', jsonb_build_object('n', n), $2::timestamptz FROM generate_series(1, $3::int) n`,
    [target, AT, N]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM auth_users WHERE id=$1', [ownerUser]);
      // platform_audit_log is append-only by design: its test rows stay.
      await owner.end().catch(() => {});
    }
    await disconnectDatabases();
  });

  it('pages 150 audit rows sharing one timestamp without losing or repeating any', async () => {
    const rows = await pageAll(async (q) => {
      const page = await platformAuditList({ accountId: target, cursor: q.cursor, limit: q.limit });
      return { rows: page, next: nextCursor(page, page.map((r) => r.id), q.limit) };
    });
    expect(rows).toHaveLength(N);
    expect(new Set(rows.map((r) => r.id)).size).toBe(N);
    expect(rows.every((r) => r.cursorAt === AT)).toBe(true);
    // Newest first, ties by id descending.
    const ids = rows.map((r) => r.id);
    expect(ids).toEqual([...ids].sort().reverse());
    // An older client's bare-time cursor includes the instant again (never skips it).
    expect(await platformAuditList({ accountId: target, cursor: { at: AT, id: null }, limit: 100 })).toHaveLength(100);
  });

  it('pages 150 workspaces sharing one creation time without losing or repeating any', async () => {
    const rows = await pageAll(async (q) => {
      const page = await listTenants({ search: `KS ${tag}`, cursor: q.cursor, limit: q.limit });
      return { rows: page.tenants, next: page.nextCursor };
    });
    expect(rows.map((r) => r.accountId).sort()).toEqual([...accounts].sort());
    expect(rows.every((r) => !('cursorAt' in r))).toBe(true);
  });
});
