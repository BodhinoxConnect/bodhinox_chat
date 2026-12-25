// ca1-e: a dispatch that failed while the database cannot store it either. The rest is proved in test-call.integration.test.ts.
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ withTenant: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/db/prisma', () => ({ getPrisma: () => 'app', getWorkerPrisma: () => 'worker' }));

import { startTestCall } from './test-call';

afterEach(() => { vi.restoreAllMocks(); });

it('still closes the room, which may exist, and answers dispatch_failed', async () => {
  const lines: string[] = [];
  vi.spyOn(console, 'warn').mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
  h.withTenant.mockResolvedValueOnce({ callId: 'call-1', room: 'app_room-1', claim: 'bvc_secret', maxCallSeconds: 300 })
    .mockRejectedValueOnce(new Error('connection lost for app_room-1'));
  const closeTestRoom = vi.fn(async () => true);
  const livekit = { browserToken: async () => 'jwt', createTestRoom: async () => { throw Object.assign(new Error('x'), { code: 'timeout' }); }, closeTestRoom };
  const config = { url: 'wss://bodhinox-test.livekit.cloud', apiKey: 'k', apiSecret: 's', agentName: 'a' };
  await expect(startTestCall({ accountId: 'a', userId: 'u', role: 'agent' }, 'agent-1', { config, livekit })).rejects.toMatchObject({ code: 'dispatch_failed', status: 502 });
  expect(closeTestRoom).toHaveBeenCalledExactlyOnceWith(config, 'app_room-1');
  expect(lines.join()).toContain('not_stored');
  expect(lines.join()).not.toMatch(/app_|bvc_|jwt|call-1/);
});
