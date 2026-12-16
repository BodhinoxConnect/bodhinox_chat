// Send now on a scheduled campaign: what happens to its initial dispatch job.
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The tenant transaction is faked: it records statements and answers the dispatchable read.
const h = vi.hoisted(() => ({ statements: [] as string[], off: [] as string[], ok: true }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_scope: unknown, work: (tx: unknown) => unknown) => work({
  $queryRaw: async (strings: TemplateStringsArray) => { h.statements.push(strings.join('?')); return [{ ok: h.ok, id: 'b' }]; },
  $executeRaw: async (strings: TemplateStringsArray) => { h.statements.push(strings.join('?')); return 1; },
}) }));
vi.mock('@/lib/billing/entitlements', async (original) => {
  const actual = await original<typeof import('@/lib/billing/entitlements')>();
  return { ...actual, getEntitlements: vi.fn(async () => ({ planId: 'basic', planName: 'Starter', overridden: { features: [], limits: [] },
    features: Object.fromEntries(actual.FEATURES.map((f) => [f, !h.off.includes(f)])),
    limits: Object.fromEntries(actual.LIMITS.map((k) => [k, null])) })) };
});

import { getEntitlements } from '@/lib/billing/entitlements';
import { broadcastDispatchable, planSendNow, rescheduleBroadcast, startScheduledNow } from './schedule';

const scope = { accountId: '11111111-1111-4111-8111-111111111111', userId: 'u', role: 'agent' as const };
const ID = '22222222-2222-4222-8222-222222222222';
beforeEach(() => { h.statements = []; h.off = []; h.ok = true; vi.mocked(getEntitlements).mockClear(); });

describe('plan gates on a scheduled campaign', () => {
  it('refuses to move a schedule without scheduled campaigns on the plan, changing nothing', async () => {
    h.off = ['campaign_scheduling'];
    await expect(rescheduleBroadcast(scope, ID, new Date(Date.now() + 3_600_000).toISOString()))
      .rejects.toMatchObject({ status: 402, code: 'plan_limit' });
    expect(h.statements).toEqual([]);
  });

  it('moves a schedule when the plan has both features', async () => {
    await rescheduleBroadcast(scope, ID, new Date(Date.now() + 3_600_000).toISOString());
    expect(h.statements.some((s) => s.includes('UPDATE broadcasts SET scheduled_at'))).toBe(true);
  });

  it('refuses to start a campaign now without campaigns on the plan', async () => {
    h.off = ['broadcasts'];
    await expect(startScheduledNow(scope, ID)).rejects.toMatchObject({ status: 402 });
    expect(h.statements).toEqual([]);
  });

  it('holds a campaign the plan no longer covers, reading the plan in the same transaction', async () => {
    expect(await broadcastDispatchable(scope.accountId, ID)).toBe(true);
    h.off = ['broadcasts'];
    expect(await broadcastDispatchable(scope.accountId, ID)).toBe(false);
    h.ok = false;
    vi.mocked(getEntitlements).mockClear();
    expect(await broadcastDispatchable(scope.accountId, ID)).toBe(false);
    expect(getEntitlements).not.toHaveBeenCalled();
  });
});

describe('planSendNow', () => {
  it('moves a waiting job to now', () => {
    expect(planSendNow({ jobStatus: 'pending', held: false, canRebuildJob: false })).toEqual({ kind: 'move' });
  });

  it('queues the same job again when it ran without starting the campaign', () => {
    expect(planSendNow({ jobStatus: 'done', held: false, canRebuildJob: false })).toEqual({ kind: 'requeue' });
    expect(planSendNow({ jobStatus: 'failed', held: false, canRebuildJob: false })).toEqual({ kind: 'requeue' });
  });

  it('says a running job is already starting', () => {
    expect(planSendNow({ jobStatus: 'running', held: false, canRebuildJob: true })).toMatchObject({ kind: 'refuse', code: 'already_starting' });
  });

  it('writes a new job when the old one is gone only if nothing it carried is lost', () => {
    expect(planSendNow({ jobStatus: null, held: false, canRebuildJob: true })).toEqual({ kind: 'insert' });
    expect(planSendNow({ jobStatus: null, held: false, canRebuildJob: false })).toMatchObject({ kind: 'refuse', code: 'job_missing' });
  });

  it('refuses while the workspace is held, whatever the job state, instead of claiming it is starting', () => {
    for (const jobStatus of ['pending', 'done', null])
      expect(planSendNow({ jobStatus, held: true, canRebuildJob: true })).toMatchObject({ kind: 'refuse', code: 'workspace_held' });
  });
});
