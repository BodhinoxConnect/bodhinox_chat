// ca1-d: the test times activateVoiceLine takes, checked before the database is asked. The rest is in line-steps.integration.test.ts.
import { beforeEach, expect, it, vi } from 'vitest';
import { withTenant } from '@/lib/db/tenant';
import { activateVoiceLine, allowVoiceLineForward, connectVoiceLine } from './lines';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: vi.fn(async () => []) }));

const HOUR = 3_600_000;
const activate = (sip: Date, rang: Date) => activateVoiceLine({ accountId: '11111111-1111-4111-8111-111111111111' },
  { lineId: '22222222-2222-4222-8222-222222222222', agentId: '33333333-3333-4333-8333-333333333333', directSipRefusedAt: sip, callRangAt: rang });

beforeEach(() => { vi.useFakeTimers({ now: new Date('2027-03-20T12:00:00Z') }); return () => { vi.useRealTimers(); }; });

it('needs both outside tests, done and less than 24 hours old', async () => {
  const ago = (ms: number) => new Date(Date.now() - ms);
  for (const bad of [ago(24 * HOUR), ago(48 * HOUR), ago(-1), new Date(NaN)]) {
    await expect(activate(bad, ago(HOUR))).rejects.toMatchObject({ code: 'invalid_test_times' });
    await expect(activate(ago(HOUR), bad)).rejects.toMatchObject({ code: 'invalid_test_times' });
  }
  expect(withTenant).not.toHaveBeenCalled();
  // Good times: the database is asked for the line, on the worker role.
  await expect(activate(ago(24 * HOUR - 1), ago(0))).rejects.toMatchObject({ code: 'line_not_found' });
  expect(withTenant).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ role: 'owner' }), expect.any(Function), 'worker');
});

it('checks the time of every other test too, before anything is asked (ca3-b)', async () => {
  vi.mocked(withTenant).mockClear();
  const ctx = { accountId: '11111111-1111-4111-8111-111111111111' }, lineId = '22222222-2222-4222-8222-222222222222', good = new Date(Date.now() - HOUR);
  for (const bad of [new Date(Date.now() - 24 * HOUR), new Date(Date.now() + 1), new Date(NaN)]) {
    for (const step of [
      () => activateVoiceLine(ctx, { lineId, agentId: lineId, directSipRefusedAt: good, callRangAt: good, fallbackHeardAt: bad }),
      () => connectVoiceLine(ctx, { lineId, directSipRefusedAt: bad, callRangAt: good }),
      () => connectVoiceLine(ctx, { lineId, directSipRefusedAt: good, callRangAt: bad }),
      () => allowVoiceLineForward(ctx, lineId, { number: '919812345678', answeredAt: bad }),
    ]) await expect(step()).rejects.toMatchObject({ code: 'invalid_test_times' });
  }
  expect(withTenant).not.toHaveBeenCalled();
});
