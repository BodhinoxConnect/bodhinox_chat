import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ waits: [] as number[], fail: false, calls: [] as unknown[][] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (scope: unknown, fn: (tx: unknown) => Promise<unknown>) => {
    if (h.fail) throw new Error('pool exhausted');
    return fn({
      $queryRaw: async (...args: unknown[]) => { h.calls.push([scope, ...args]); return [{ wait_ms: h.waits.shift() ?? 0 }]; },
    });
  },
}));

import { bulkSendIntervalMs, bulkSendsPerSecond, COEXISTENCE_MIN_INTERVAL_MS, DEFAULT_BULK_SENDS_PER_SECOND, paceBulkSend, reserveBulkSendSlot } from './send-pacing';

afterEach(() => {
  vi.useRealTimers();
  h.waits = []; h.fail = false; h.calls = [];
});

describe('bulk send rate', () => {
  it('reads WHATSAPP_BULK_SENDS_PER_SECOND within 1..80 and falls back to a conservative default', () => {
    expect(DEFAULT_BULK_SENDS_PER_SECOND).toBe(10);
    expect(bulkSendsPerSecond(undefined)).toBe(10);
    expect(bulkSendsPerSecond('20')).toBe(20);
    expect(bulkSendsPerSecond(' 80 ')).toBe(80);
    for (const bad of ['0', '81', '-5', 'fast', '', '1e3', '10;DROP']) expect(bulkSendsPerSecond(bad)).toBe(10);
    expect(bulkSendIntervalMs('10')).toBe(100);
    expect(bulkSendIntervalMs('3')).toBe(334);
  });
});

describe('reserveBulkSendSlot', () => {
  it("reserves in the number's own workspace and returns the database's wait", async () => {
    h.waits = [250];
    expect(await reserveBulkSendSlot('acct-1', 'pn-1', 100)).toBe(250);
    expect(h.calls[0][0]).toEqual({ accountId: 'acct-1', role: 'owner' });
    expect(h.calls[0]).toContain('pn-1');
  });

  it('caps phone-app (coexistence) numbers at 20 per second in the same statement', async () => {
    h.waits = [40];
    expect(await reserveBulkSendSlot('acct-1', 'pn-1', 12)).toBe(40);
    const sql = (h.calls[0][1] as TemplateStringsArray).join('?');
    expect(sql).toMatch(/coexistence_onboarded_at IS NOT NULL/);
    expect(sql).toMatch(/GREATEST\(\?::int, CASE WHEN EXISTS/);
    expect(h.calls[0]).toContain(COEXISTENCE_MIN_INTERVAL_MS);
    expect(h.calls[0]).toContain(12);
    expect(COEXISTENCE_MIN_INTERVAL_MS).toBe(50);
  });
});

describe('paceBulkSend', () => {
  it('waits for the reserved slot outside the database transaction', async () => {
    vi.useFakeTimers();
    h.waits = [300];
    let done = false;
    const paced = paceBulkSend('acct-1', 'pn-1').then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(299);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await paced;
    expect(done).toBe(true);
  });

  it('never throws: when the slot cannot be reserved it waits one interval on its own', async () => {
    vi.useFakeTimers();
    h.fail = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let done = false;
    const paced = paceBulkSend('acct-1', 'pn-1').then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(bulkSendIntervalMs() - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(paced).resolves.toBeUndefined();
    // Fixed text only: no ids, numbers or error detail in the log.
    expect(warn).toHaveBeenCalledWith('[send-pacing] slot reservation failed; pacing locally');
    warn.mockRestore();
  });
});
