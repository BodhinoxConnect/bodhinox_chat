import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  numbers: [] as Record<string, unknown>[],
  accounts: [] as { account_id: string }[],
  enqueued: [] as unknown[][],
  sync: vi.fn(),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: async () => h.accounts }) }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: async (...args: unknown[]) => { h.enqueued.push(args); return 'job'; } }));
vi.mock('@/lib/data/admin', () => ({
  createAdminClient: (scope: unknown) => {
    const b = { select: () => b, eq: () => b, then: (resolve: (r: unknown) => unknown) => resolve({ data: h.numbers, error: null }), scope };
    return { from: () => b };
  },
}));
vi.mock('./template-sync', async (original) => ({ ...(await original<typeof import('./template-sync')>()), syncTemplatesFromMeta: h.sync }));

import { TemplateSyncMetaError } from './template-sync';
import { resetTemplateSyncScheduleForTests, runScheduledTemplateSync, scheduleTemplateSync, templateSyncDedupeKey, TEMPLATE_SYNC_JOB } from './template-sync-job';

const number = (id: string, extra: Record<string, unknown> = {}) => ({
  id, account_id: 'acct', user_id: 'owner-1', status: 'connected', access_token: 'enc', waba_id: 'waba-1', is_default: false,
  created_at: '2026-01-01T00:00:00Z', ...extra,
});

beforeEach(() => {
  h.numbers = []; h.accounts = []; h.enqueued = []; h.sync.mockReset().mockResolvedValue({ total: 0, inserted: 0, updated: 0, errors: [], truncated: false });
  resetTemplateSyncScheduleForTests();
});

describe('daily template sync scheduling', () => {
  it('queues one job per workspace per UTC day, and checks at most hourly', async () => {
    h.accounts = [{ account_id: 'a1' }, { account_id: 'a2' }];
    const now = Date.UTC(2026, 11, 13, 10);
    expect(await scheduleTemplateSync(now)).toBe(2);
    expect(h.enqueued).toEqual([
      [TEMPLATE_SYNC_JOB, {}, { tenantId: 'a1', dedupeKey: templateSyncDedupeKey('a1', now), maxAttempts: 3 }],
      [TEMPLATE_SYNC_JOB, {}, { tenantId: 'a2', dedupeKey: templateSyncDedupeKey('a2', now), maxAttempts: 3 }],
    ]);
    expect(await scheduleTemplateSync(now + 60_000)).toBe(0);
    expect(templateSyncDedupeKey('a1', now)).toBe(templateSyncDedupeKey('a1', Date.UTC(2026, 11, 13, 23, 59)));
    expect(templateSyncDedupeKey('a1', now)).not.toBe(templateSyncDedupeKey('a1', Date.UTC(2026, 11, 14, 0, 1)));
  });
});

describe('runScheduledTemplateSync', () => {
  it('fetches each WABA once with a connected number that has a token, default number first', async () => {
    h.numbers = [
      number('n1'), number('n2', { is_default: true, user_id: 'owner-2' }), number('n3', { waba_id: 'waba-2' }),
      number('n4', { waba_id: 'waba-3', status: 'disconnected' }), number('n5', { waba_id: 'waba-4', access_token: null }),
    ];
    await runScheduledTemplateSync('acct');
    const args = h.sync.mock.calls[0][0];
    expect(args.wabaNumbers.map((n: { id: string }) => n.id)).toEqual(['n2', 'n3']);
    expect(args).toMatchObject({ accountId: 'acct', userId: 'owner-2', events: { context: { accountId: 'acct', role: 'owner' }, worker: true } });
  });

  it('does nothing without a connected number', async () => {
    h.numbers = [number('n1', { status: 'disconnected' })];
    expect(await runScheduledTemplateSync('acct')).toBeNull();
    expect(h.sync).not.toHaveBeenCalled();
  });

  it("logs a Meta refusal or timeout as a category only and completes; tomorrow's run tries again", async () => {
    h.numbers = [number('n1')];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.sync.mockRejectedValueOnce(new TemplateSyncMetaError(401, 'Token for +1 555 expired'));
    expect(await runScheduledTemplateSync('acct')).toBeNull();
    h.sync.mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    expect(await runScheduledTemplateSync('acct')).toBeNull();
    expect(warn.mock.calls).toEqual([
      ['[template-sync] scheduled sync skipped', { category: 'meta_401' }],
      ['[template-sync] scheduled sync skipped', { category: 'timeout' }],
    ]);
    warn.mockRestore();
    // A database error is thrown so the job retries.
    h.sync.mockRejectedValueOnce(new Error('connection reset'));
    await expect(runScheduledTemplateSync('acct')).rejects.toThrow('connection reset');
  });
});
