// v3.0-a and A01: the bulk archive and mute actions are refused before any database work while their switch is off.
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ transactions: 0 }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, run: (tx: unknown) => unknown) => {
    h.transactions += 1;
    return run({ $queryRaw: async () => [], $executeRaw: async () => 0 });
  },
}));

import { bulkConversationAction, MAX_BULK_IDS } from './bulk-actions';

const ID = '33333333-3333-4333-8333-333333333333';
const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' as const };
const run = (action: unknown, ids = [ID]) => bulkConversationAction(ctx, { action, target: { ids } });

afterEach(() => { vi.unstubAllEnvs(); h.transactions = 0; });

describe.each([['archive', 'INBOX_ARCHIVE_ENABLED'], ['unarchive', 'INBOX_ARCHIVE_ENABLED'], ['mute', 'INBOX_CHAT_TOOLS_ENABLED'],
  ['unmute', 'INBOX_CHAT_TOOLS_ENABLED']])('bulk %s', (type, name) => {
  it('is refused while the switch is off', async () => {
    await expect(run({ type })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(h.transactions).toBe(0);
  });
  it('takes no extra field and at most MAX_BULK_IDS ids', async () => {
    vi.stubEnv(name, 'true');
    await expect(run({ type, force: true })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(run({ type }, Array.from({ length: MAX_BULK_IDS + 1 }, () => ID))).rejects.toMatchObject({ code: 'invalid_request' });
    expect(h.transactions).toBe(0);
    expect(await run({ type })).toEqual({ matched: 0, changed: 0, refusedIds: [ID] });
  });
});
