// v2.2-g: the appointments.calendar_sync job reaches its handler with its marks. `sweep` is what removes the events of
// appointments cancelled while the calendar was disconnected; without it a reconnect leaves them, and their times stay blocked.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sync: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: vi.fn() }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('./scope', () => ({ withJobScope: (_scope: unknown, fn: () => unknown) => fn() }));
vi.mock('@/lib/integrations/google-calendar/sync', () => ({ handleCalendarSyncJob: h.sync, enqueueCalendarSync: vi.fn(), getAppointmentCalendar: vi.fn() }));

import { handleJob } from './handlers';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const APPOINTMENT = '22222222-2222-4222-8222-222222222222';
const run = (payload: Record<string, unknown>) => handleJob({ id: '33333333-3333-4333-8333-333333333333', type: 'appointments.calendar_sync',
  tenant_id: ACCOUNT, payload: { appointmentId: APPOINTMENT, version: 2, ...payload }, attempts: 1, max_attempts: 5 } as unknown as Parameters<typeof handleJob>[0]);

describe('appointments.calendar_sync job', () => {
  beforeEach(() => h.sync.mockClear());

  it.each([
    [{}, { unchecked: false, sweep: false, late: 0 }],
    [{ unchecked: true }, { unchecked: true, sweep: false, late: 0 }],
    [{ sweep: true, late: 2 }, { unchecked: false, sweep: true, late: 2 }],
    [{ reassigned: true }, { unchecked: false, sweep: false, late: 0, reassigned: true }],
  ])('passes %j on', async (payload, marks) => {
    await run(payload);
    expect(h.sync).toHaveBeenCalledExactlyOnceWith(ACCOUNT, { appointmentId: APPOINTMENT, version: 2, ...marks }, { attempts: 1, maxAttempts: 5 });
  });
});
