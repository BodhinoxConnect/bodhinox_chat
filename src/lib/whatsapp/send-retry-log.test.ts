// recordSendRetry is best-effort: a failed write never throws and logs only the source and outcome.
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fail: true, statements: [] as unknown[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => Promise<unknown>) => {
    if (h.fail) throw new Error('connection refused to db at +15551234567');
    return work({ $executeRaw: async (...args: unknown[]) => { h.statements.push(args); return 1; } });
  },
}));

import { recordSendRetry } from './send-retry-log';

describe('recordSendRetry', () => {
  afterEach(() => { vi.restoreAllMocks(); h.statements = []; });

  it('never throws and logs ids-free fields only when the write fails', async () => {
    h.fail = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(recordSendRetry({ accountId: 'a', source: 'flow', attempt: 1, outcome: 'retrying', reasonCode: 'meta_130429',
      conversationId: 'c', providerMessageId: 'wamid.X' })).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledWith('[send-retry] log write failed', { source: 'flow', outcome: 'retrying' });
    expect(JSON.stringify(spy.mock.calls)).not.toContain('+1555');
  });

  it('writes one statement when the database answers', async () => {
    h.fail = false;
    await recordSendRetry({ accountId: 'a', source: 'campaign', attempt: 'next', outcome: 'retrying', reasonCode: 'meta_4',
      broadcastId: 'b', recipientId: 'r' });
    expect(h.statements).toHaveLength(1);
  });
});
