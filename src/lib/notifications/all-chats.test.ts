import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyAllChatsEnabled, seedOwnerAlertPreferences } from './all-chats';

afterEach(() => vi.unstubAllEnvs());

describe('NOTIFY_ALL_CHATS_ENABLED (v1.1-l)', () => {
  it("is on only for exactly 'true'", () => {
    expect(notifyAllChatsEnabled({ NOTIFY_ALL_CHATS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'on', ' true']) expect(notifyAllChatsEnabled({ NOTIFY_ALL_CHATS_ENABLED: value })).toBe(false);
  });

  it('seeds the owner only while it is on', async () => {
    const tx = { $executeRaw: vi.fn(async () => 2), $queryRaw: vi.fn() };
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', '');
    await seedOwnerAlertPreferences(tx as never, 'a', 'u');
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    await seedOwnerAlertPreferences(tx as never, 'a', 'u');
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});
