// v3.0-d: outside their shift a member's heartbeat is accepted but not written, only while AGENT_STATUS_V2_ENABLED is on.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ isOpen: vi.fn(), execute: vi.fn(), query: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({ $executeRawUnsafe: h.execute, $queryRawUnsafe: h.query, $queryRaw: h.query }),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => undefined }));
vi.mock('@/lib/inbox/hours', () => ({ isOpen: h.isOpen }));

import { executeRpc } from './rpc';

const context = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' as const };
const beat = () => executeRpc('touch_presence', { p_status: 'online' }, context, true);

beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); });

it('skips the write off shift', async () => {
  h.isOpen.mockResolvedValue(false);
  expect(await beat()).toEqual({ data: null, error: null });
  expect(h.isOpen).toHaveBeenCalledWith(expect.anything(), context.accountId, { kind: 'member', userId: context.userId });
  expect(h.execute).not.toHaveBeenCalled();
});
it('writes on shift, and without asking while the switch is off', async () => {
  h.isOpen.mockResolvedValue(true);
  expect((await beat()).error).toBeNull();
  expect(h.execute).toHaveBeenCalledTimes(1);
  vi.stubEnv('AGENT_STATUS_V2_ENABLED', '');
  h.isOpen.mockClear();
  expect((await beat()).error).toBeNull();
  expect(h.execute).toHaveBeenCalledTimes(2);
  expect(h.isOpen).not.toHaveBeenCalled();
});
it('leaves every other function alone', async () => {
  h.isOpen.mockResolvedValue(false);
  h.query.mockResolvedValue([{ id: 'x' }]);
  await executeRpc('mark_conversation_read', { p_conversation_id: context.accountId }, context, true);
  expect(h.isOpen).not.toHaveBeenCalled();
});
