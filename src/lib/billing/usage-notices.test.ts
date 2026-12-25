import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';

const h = vi.hoisted(() => ({
  recordBillingNotice: vi.fn(),
  withTenant: vi.fn(),
  getEntitlements: vi.fn(),
}));
vi.mock('./billing-notify', () => ({ recordBillingNotice: h.recordBillingNotice }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('./entitlements', () => ({ getEntitlements: h.getEntitlements }));

import { notifyLimitRefused, reachedThresholds, recordUsageNotices } from './usage-notices';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';

function fakeTx(newRows: boolean, reads: unknown[][] = []) {
  const inserts: unknown[][] = [];
  const queryRaw = vi.fn(async () => reads.shift() ?? []);
  const tx = {
    $queryRaw: queryRaw,
    $executeRaw: vi.fn(async (_s: TemplateStringsArray, ...values: unknown[]) => { inserts.push(values); return newRows ? 1 : 0; }),
  } as unknown as TenantTransaction;
  return { tx, inserts, queryRaw };
}

beforeEach(() => {
  h.recordBillingNotice.mockReset().mockResolvedValue(undefined);
  h.withTenant.mockReset().mockImplementation(async (_c: unknown, fn: (tx: unknown) => unknown) => fn(fakeTx(true).tx));
  h.getEntitlements.mockReset();
});

describe('reachedThresholds', () => {
  it('fires at 80% and 100% of a finite limit only', () => {
    expect(reachedThresholds(79, 100)).toEqual([]);
    expect(reachedThresholds(80, 100)).toEqual([80]);
    expect(reachedThresholds(100, 100)).toEqual([80, 100]);
    expect(reachedThresholds(5_000, null)).toEqual([]);
    expect(reachedThresholds(0, 0)).toEqual([80, 100]);
  });
});

describe('recordUsageNotices', () => {
  it('records each reached threshold once per month and notifies only for a new row', async () => {
    const { tx, inserts } = fakeTx(true);
    const at = new Date('2026-11-05T10:00:00Z');
    expect(await recordUsageNotices(tx, ACCOUNT, { key: 'contacts', used: 1000, limit: 1000, planName: 'Basic', at })).toEqual([80, 100]);
    expect(inserts.map((v) => v.slice(1, 4))).toEqual([['contacts', '2026-11', 80], ['contacts', '2026-11', 100]]);
    // Both rows are kept; only the highest is announced (no 80% warning at the same moment as 100%).
    expect(h.recordBillingNotice).toHaveBeenCalledTimes(1);
    expect(h.recordBillingNotice).toHaveBeenCalledWith(tx, ACCOUNT, 'usage_reached', 'usage:contacts:2026-11:100',
      { plan: 'Basic', number: expect.stringContaining('1,000/1,000') });
    h.recordBillingNotice.mockClear();
    await recordUsageNotices(fakeTx(true).tx, ACCOUNT, { key: 'contacts', used: 850, limit: 1000, planName: 'Basic', at });
    expect(h.recordBillingNotice).toHaveBeenCalledWith(expect.anything(), ACCOUNT, 'usage_warning', 'usage:contacts:2026-11:80', expect.objectContaining({ plan: 'Basic' }));

    h.recordBillingNotice.mockClear();
    const again = fakeTx(false);
    expect(await recordUsageNotices(again.tx, ACCOUNT, { key: 'contacts', used: 1000, limit: 1000, planName: 'Basic', at })).toEqual([]);
    expect(h.recordBillingNotice).not.toHaveBeenCalled();
  });

  it('writes nothing for an unlimited key or below 80%', async () => {
    const { tx, inserts } = fakeTx(true);
    await recordUsageNotices(tx, ACCOUNT, { key: 'ai_messages', used: 10_000, limit: null, planName: 'Enterprise' });
    await recordUsageNotices(tx, ACCOUNT, { key: 'ai_messages', used: 10, limit: 100, planName: 'Free' });
    expect(inserts).toHaveLength(0);
    expect(h.recordBillingNotice).not.toHaveBeenCalled();
  });
});

describe('recordUsageNotices for AI calling (ca1-a)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('tells customers nothing about a voice limit while VOICE_AGENT_ENABLED is off', async () => {
    const use = { key: 'voice_lines' as const, used: 5, limit: 5, planName: 'Basic' };
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    const off = fakeTx(true);
    expect(await recordUsageNotices(off.tx, ACCOUNT, use)).toEqual([]);
    expect(off.inserts).toHaveLength(0);
    expect(h.recordBillingNotice).not.toHaveBeenCalled();
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    expect(await recordUsageNotices(fakeTx(true).tx, ACCOUNT, use)).toEqual([80, 100]);
  });
});

describe('recordUsageNotices with the workspace\u2019s own settings (v1.3-e)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const use = { key: 'contacts' as const, limit: 1000, planName: 'Basic', at: new Date('2026-11-05T10:00:00Z') };
  const saved = (thresholds: number[] | null, recipients: string[] | null) => [{ usage_thresholds: thresholds, usage_recipients: recipients }];

  it('reads no settings while the switch is off', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', '');
    const { tx, queryRaw } = fakeTx(true, [saved([100], [ACCOUNT])]);
    expect(await recordUsageNotices(tx, ACCOUNT, { ...use, used: 850 })).toEqual([80]);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(h.recordBillingNotice.mock.calls[0]).toHaveLength(5);
  });

  it('skips 80% when the workspace removed it, never 100%', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
    const at85 = fakeTx(true, [saved([90, 100], null)]);
    expect(await recordUsageNotices(at85.tx, ACCOUNT, { ...use, used: 850 })).toEqual([]);
    expect(at85.inserts).toHaveLength(0);
    expect(h.recordBillingNotice).not.toHaveBeenCalled();
    expect(await recordUsageNotices(fakeTx(true, [saved([90, 100], null)]).tx, ACCOUNT, { ...use, used: 1000 })).toEqual([100]);
    expect(h.recordBillingNotice).toHaveBeenCalledWith(expect.anything(), ACCOUNT, 'usage_reached', 'usage:contacts:2026-11:100', expect.any(Object));
  });

  it('tells only the chosen people', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
    const { tx } = fakeTx(true, [saved(null, ['u2', 'gone']), [{ user_id: 'u1' }, { user_id: 'u2' }]]);
    await recordUsageNotices(tx, ACCOUNT, { ...use, used: 850 });
    expect(h.recordBillingNotice).toHaveBeenCalledWith(tx, ACCOUNT, 'usage_warning', 'usage:contacts:2026-11:80', expect.any(Object), ['u2']);
  });

  it('recordBillingNotice writes in-app rows for those people only; the email job stays', async () => {
    const { recordBillingNotice } = await vi.importActual<typeof import('./billing-notify')>('./billing-notify');
    const admins = [{ user_id: 'u1' }, { user_id: 'u2' }];
    const chosen = fakeTx(true, [admins]);
    await recordBillingNotice(chosen.tx, ACCOUNT, 'usage_warning', 'k', {}, ['u2', 'agent']);
    expect(chosen.inserts.slice(0, -1).map((v) => v[2])).toEqual(['u2']);
    expect(chosen.inserts.at(-1)![0]).toBe('billing.email');
    const all = fakeTx(true, [admins]);
    await recordBillingNotice(all.tx, ACCOUNT, 'usage_warning', 'k');
    expect(all.inserts.slice(0, -1).map((v) => v[2])).toEqual(['u1', 'u2']);
    expect(all.inserts.at(-1)![0]).toBe('billing.email');
  });
});

describe('notifyLimitRefused', () => {
  it('records the 100% notice on the worker for a finite limit, nothing for an unlimited one', async () => {
    h.getEntitlements.mockResolvedValue({ planName: 'Free', limits: { seats: 1, contacts: null } });
    await notifyLimitRefused(ACCOUNT, 'seats');
    expect(h.withTenant).toHaveBeenCalledWith({ accountId: ACCOUNT, role: 'owner' }, expect.any(Function), { worker: true });
    expect(h.recordBillingNotice).toHaveBeenCalledWith(expect.anything(), ACCOUNT, 'usage_reached', expect.stringMatching(/^usage:seats:\d{4}-\d{2}:100$/), expect.any(Object));
    h.recordBillingNotice.mockClear();
    await notifyLimitRefused(ACCOUNT, 'contacts');
    expect(h.recordBillingNotice).not.toHaveBeenCalled();
  });

  it('never throws and logs no detail when the notice fails', async () => {
    h.withTenant.mockRejectedValueOnce(new Error('connection refused: row value'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(notifyLimitRefused(ACCOUNT, 'seats')).resolves.toBeUndefined();
    expect(JSON.stringify(error.mock.calls)).not.toContain('row value');
    error.mockRestore();
  });
});
