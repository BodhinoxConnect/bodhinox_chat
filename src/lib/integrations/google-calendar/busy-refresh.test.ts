// v2.2-g: how many calendars one request may read. A public booking for any practitioner is one unauthenticated request.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], claimed: [] as string[][] }));
vi.mock('./connection', () => ({
  forgetCalendarAccessToken: vi.fn(),
  calendarAccessToken: vi.fn(async () => ({ ok: false, reason: 'google_failed' })),
  calendarWorker: async (_account: string, work: (tx: unknown) => Promise<unknown>) => work({
    $executeRaw: async () => 1,
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join('?');
      if (text.includes('FROM appointment_staff p')) return h.rows;
      if (text.includes('FROM appointment_settings')) return [{ horizon_days: 365 }];
      if (text.includes('SET busy_claimed_until')) {
        const ids = values.find(Array.isArray) as string[];
        h.claimed.push(ids);
        return ids.map((id) => ({ id }));
      }
      return [];
    },
  }),
}));

import { refreshCalendarBusy } from './busy';

const scope = { serviceId: 's', locationId: 'l' };
const calendars = (n: number, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => ({
  staff_id: `staff-${i}`, connection_id: `c-${i}`, status: 'active', busy_fetched_at: null, busy_to: null, last_read_error_at: null, ...over }));

beforeEach(() => {
  h.claimed = [];
  vi.stubEnv('GOOGLE_CALENDAR_ENABLED', 'true');
  vi.stubEnv('GOOGLE_CALENDAR_CLIENT_ID', 'id');
  vi.stubEnv('GOOGLE_CALENDAR_CLIENT_SECRET', 'secret');
  vi.stubEnv('APP_URL', 'https://app.test');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('a booking for any practitioner', () => {
  it('reads ten calendars at most and says that the others are unchecked', async () => {
    h.rows = calendars(50);
    const { unchecked } = await refreshCalendarBusy('a', scope, 'book');
    expect(h.claimed.map((ids) => ids.length)).toEqual([10]);
    expect(unchecked).toHaveLength(50);
  });

  it('leaves calendars alone for a minute after a failed read, but always tries when there is only one', async () => {
    const failed = { last_read_error_at: new Date(Date.now() - 10_000) };
    h.rows = calendars(3, failed);
    expect((await refreshCalendarBusy('a', scope, 'book')).unchecked).toHaveLength(3);
    expect(h.claimed).toEqual([]);
    h.rows = calendars(1, failed);
    await refreshCalendarBusy('a', scope, 'book');
    expect(h.claimed).toEqual([['c-0']]);
  });
});
