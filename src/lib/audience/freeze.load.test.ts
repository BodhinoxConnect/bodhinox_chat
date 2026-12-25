// Freezing a segment of 100,000 people (v3.1-b): queued, copied by one run of the job, exactly once each.
// RUN_LOAD_TESTS=1 npx vitest run --maxWorkers=1 src/lib/audience/freeze.load.test.ts (env from .env.test.docker).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { freezeSegment, handleFreezeSegmentJob } from './freeze';
import { listLists } from './lists';
import { createSegment } from './segments';

const enabled = process.env.RUN_LOAD_TESTS === '1' && Boolean(fixtureDatabaseUrls());
const PEOPLE = 100_000;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture;

describe.skipIf(!enabled)('freeze a segment of 100,000 people', { timeout: 300_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true');
    ({ a, b } = await createTenantPair({ label: 'freeze-load' }));
    await q(`INSERT INTO contacts(account_id,user_id,name,phone,company)
      SELECT $1, $2, 'Load ' || g, '+9170' || lpad(g::text, 8, '0'), 'Load Co' FROM generate_series(1, ${PEOPLE}) g`, [a.accountId, a.context.userId]);
    await q('ANALYZE contacts');
  }, 300_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a && b) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 300_000);

  it('copies everyone in one run within a minute, and nobody twice', async () => {
    const ctx = a.users.agent.context;
    const segment = await createSegment(ctx, { name: 'Everyone', filter: { conditions: [{ field: 'company', op: 'contains', value: 'Load Co' }] } });
    const { list, queued } = await freezeSegment(ctx, segment.id);
    expect([queued, list.freeze_state]).toEqual([true, 'pending']);
    const payload = { listId: list.id, segmentId: segment.id };
    const started = performance.now();
    await handleFreezeSegmentJob(a.accountId, payload, { attempts: 1, maxAttempts: 3 });
    expect(performance.now() - started).toBeLessThan(60_000);
    const stored = async () => (await listLists(ctx)).find((l) => l.id === list.id);
    expect(await stored()).toMatchObject({ member_count: PEOPLE, freeze_state: null });
    await handleFreezeSegmentJob(a.accountId, payload, { attempts: 2, maxAttempts: 3 });
    expect(await stored()).toMatchObject({ member_count: PEOPLE, freeze_state: null });
  });
});
