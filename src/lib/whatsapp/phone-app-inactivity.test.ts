import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(async () => [] as unknown[]),
  withTenant: vi.fn(),
  enqueue: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.query }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueTenantJobs: h.enqueue }));

import {
  describeInactivity, inactivityKey, phoneAppInactivityAlertsEnabled,
  resetPhoneAppInactivityScheduleForTests, runPhoneAppInactivity, schedulePhoneAppInactivity,
} from './phone-app-inactivity';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONFIG = '33333333-3333-4333-8333-333333333333';
const anchor = new Date('2027-02-01T00:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  resetPhoneAppInactivityScheduleForTests();
  vi.stubEnv('PHONE_APP_INACTIVITY_ALERTS_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('phone-app inactivity alerts (v1.1-e)', () => {
  it('is on only for exactly "true"', () => {
    for (const value of [undefined, '', 'TRUE', 'true ', '1', 'false'])
      expect(phoneAppInactivityAlertsEnabled({ PHONE_APP_INACTIVITY_ALERTS_ENABLED: value })).toBe(false);
    expect(phoneAppInactivityAlertsEnabled({ PHONE_APP_INACTIVITY_ALERTS_ENABLED: 'true' })).toBe(true);
  });

  it('names the label, the days silent and the days left', () => {
    const { title, body } = describeInactivity('Shop', 12);
    expect(title).toContain('Shop');
    expect(body).toContain('for 12 days');
    expect(body).toContain('within 2 days');
    expect(describeInactivity('Shop', 13).body).toContain('within 1 day.');
    expect(`${title}${body}`).not.toMatch(/\d{5,}/);
  });

  it('keys change with the silent period and the stage', () => {
    const later = new Date(anchor.getTime() + 1000);
    expect(new Set([inactivityKey(CONFIG, anchor, 12), inactivityKey(CONFIG, anchor, 13), inactivityKey(CONFIG, later, 12)]).size).toBe(3);
  });

  it('does nothing at all while the switch is off', async () => {
    vi.stubEnv('PHONE_APP_INACTIVITY_ALERTS_ENABLED', '');
    expect(await schedulePhoneAppInactivity(Date.now(), true)).toBe(0);
    expect(await runPhoneAppInactivity(ACCOUNT)).toEqual({ alerted: 0 });
    expect(h.query).not.toHaveBeenCalled();
    expect(h.withTenant).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('queues one check per workspace and looks at most every ten minutes', async () => {
    h.query.mockResolvedValue([{ account_id: ACCOUNT }, { account_id: ACCOUNT }]);
    const now = 500_000 * 3_600_000;
    await schedulePhoneAppInactivity(now);
    expect(h.enqueue).toHaveBeenCalledWith('whatsapp.phone_app_inactivity', {}, [{ tenantId: ACCOUNT, dedupeKey: `phone-app-inactive:${ACCOUNT}:500000` }], 2);
    await schedulePhoneAppInactivity(now + 9 * 60_000);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    await schedulePhoneAppInactivity(now + 10 * 60_000);
    expect(h.enqueue).toHaveBeenCalledTimes(2);
  });
});
