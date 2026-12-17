// A burst on one incoming webhook link. Opt-in and local-only:
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/integrations/incoming-hooks/incoming-hooks.load.test.ts
// (env from .env.test.docker). Real route, limiter and database: every accepted post is one receipt and one job, the
// same key is one receipt, and the hourly cap holds under concurrency.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/hooks/in/[token]/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { generateHookToken } from './token';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture | undefined, b: TenantFixture | undefined;

async function burst(cap: number, key: (i: number) => string) {
  const token = generateHookToken();
  const [{ id }] = await q<{ id: string }>(`INSERT INTO incoming_hooks(account_id,name,token_hash,token_prefix,action,mapping,hourly_cap)
    VALUES($1,'Burst',$2,$3,'save_contact','{"phone":"phone"}',$4) RETURNING id`, [a!.accountId, token.hash, token.prefix, cap]);
  const results = await Promise.all(Array.from({ length: 200 }, async (_, i) => {
    const res = await POST(new Request(`https://crm.test/api/hooks/in/${token.plaintext}`, {
      method: 'POST', body: JSON.stringify({ phone: `+9198${String(10_000_000 + i)}` }),
      headers: { 'content-type': 'application/json', 'idempotency-key': key(i) },
    }), { params: Promise.resolve({ token: token.plaintext }) });
    return { status: res.status, duplicate: (await res.json().catch(() => ({}))).duplicate === true };
  }));
  const [stored] = await q<{ receipts: number; jobs: number }>(`SELECT count(*)::int AS receipts,
      (SELECT count(*)::int FROM jobs j JOIN incoming_hook_receipts x ON j.dedupe_key='hook-in:'||x.id WHERE x.hook_id=$1) AS jobs
    FROM incoming_hook_receipts WHERE hook_id=$1`, [id]);
  const of = (status: number) => results.filter((r) => r.status === status).length;
  return { accepted: of(202), limited: of(429), duplicates: results.filter((r) => r.duplicate).length, ...stored };
}

describe.skipIf(!enabled)('incoming webhook link burst', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('INCOMING_HOOKS_ENABLED', 'true');
    ({ a, b } = await createTenantPair({ label: 'hook-load' }));
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a && b) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('keeps every one of 200 different posts', async () => {
    expect(await burst(500, () => randomUUID())).toEqual({ accepted: 200, limited: 0, duplicates: 0, receipts: 200, jobs: 200 });
  });
  it('keeps one of 200 posts with the same key', async () => {
    expect(await burst(500, () => 'same')).toEqual({ accepted: 200, limited: 0, duplicates: 199, receipts: 1, jobs: 1 });
  });
  it('holds the hourly cap', async () => {
    expect(await burst(50, () => randomUUID())).toEqual({ accepted: 50, limited: 150, duplicates: 0, receipts: 50, jobs: 50 });
  });
});
