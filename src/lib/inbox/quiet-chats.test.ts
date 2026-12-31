import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ withTenant: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/notifications/emit', () => ({ notifyHandoffUnassigned: vi.fn() }));

import { openForHandOff, openQuietChat } from './quiet-chats';

afterEach(() => { vi.restoreAllMocks(); h.withTenant.mockReset(); });

it('a failure is logged without content and never stops the assignment or hand-over it belongs to', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  h.withTenant.mockRejectedValue(new Error('secret-words'));
  expect(await openQuietChat('a', { conversationId: 'c' })).toBe(false);
  await (await openForHandOff('a', 'c'))();
  h.withTenant.mockReset().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('secret-words'));
  await (await openForHandOff('a', 'c'))();
  expect(log).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(log.mock.calls)).not.toContain('secret-words');
});
