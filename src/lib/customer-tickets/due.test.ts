import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn(), enqueue: vi.fn(), tenant: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.query }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tenant }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueTenantJobs: h.enqueue }));
vi.mock('@/lib/notifications/emit', () => ({ notifyTicketDue: vi.fn() }));

import { runTicketDueSweep, scheduleTicketDueSweeps } from './due';

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe('ticket due sweep scheduling (v2.2-e)', () => {
  it.each(['', '1', 'TRUE'])('asks the database nothing while the switch is %j', async (value) => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', value);
    expect(await scheduleTicketDueSweeps()).toBe(0);
    expect(await runTicketDueSweep('a')).toEqual({ overdue: 0, dueSoon: 0 });
    for (const fn of [h.query, h.enqueue, h.tenant]) expect(fn).not.toHaveBeenCalled();
  });

  it('offers one job per workspace and minute', async () => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    h.query.mockResolvedValue([{ account_id: 'a' }, { account_id: 'b' }]);
    expect(await scheduleTicketDueSweeps(120_500)).toBe(2);
    expect(h.enqueue).toHaveBeenCalledWith('tickets.due_sweep', {}, [{ tenantId: 'a', dedupeKey: 'ticket-due:a:2' }, { tenantId: 'b', dedupeKey: 'ticket-due:b:2' }], 2);
  });
});
