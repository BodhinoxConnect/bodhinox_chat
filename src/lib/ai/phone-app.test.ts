// v1.1-c: the AI_ON_PHONE_APP_NUMBERS_ENABLED switch and the per-chat phone-app pause read.
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ withTenant: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }));

import { aiOnPhoneAppNumbersEnabled, phoneAppReplyPaused } from './phone-app';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';

describe('aiOnPhoneAppNumbersEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(aiOnPhoneAppNumbersEnabled({ AI_ON_PHONE_APP_NUMBERS_ENABLED: 'true' })).toBe(true);
    for (const value of ['1', 'TRUE', 'True', 'on', 'yes', '', ' true']) {
      expect(aiOnPhoneAppNumbersEnabled({ AI_ON_PHONE_APP_NUMBERS_ENABLED: value })).toBe(false);
    }
    expect(aiOnPhoneAppNumbersEnabled({})).toBe(false);
  });
});

describe('phoneAppReplyPaused', () => {
  it('reads the chat as owner on the worker client and answers whether the phone-app pause runs', async () => {
    const until = new Date(Date.now() + 60 * 60_000);
    h.withTenant.mockImplementationOnce(async (_ctx, op) => op({ $queryRaw: async () => [{ bot_paused: true, bot_paused_until: until, phone_app_paused_until: until }] }));
    expect(await phoneAppReplyPaused(ACCOUNT, CONVERSATION)).toBe(true);
    expect(h.withTenant).toHaveBeenCalledWith({ accountId: ACCOUNT, role: 'owner' }, expect.any(Function), { worker: true });

    h.withTenant.mockImplementationOnce(async (_ctx, op) => op({ $queryRaw: async () => [] }));
    expect(await phoneAppReplyPaused(ACCOUNT, CONVERSATION)).toBe(false);
  });

  it('answers false on a database error', async () => {
    h.withTenant.mockRejectedValueOnce(new Error('connection refused'));
    expect(await phoneAppReplyPaused(ACCOUNT, CONVERSATION)).toBe(false);
  });
});
