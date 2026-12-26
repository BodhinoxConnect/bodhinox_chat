// v1.4-s: the per-process cache and the switch. Real database: ip-allowlist.integration.test.ts.
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: () => ({ $queryRaw: h.query }), getPrisma: vi.fn() }));
import { accountsRefusingIp, clearIpAllowlistForTests, forgetIpAllowlist, ipAllowedForApiKey, ipAllowedForSession } from './ip-allowlist';
import { ipAllowlistEnabled } from './ip-allowlist-config';

const IN = '203.0.113.9', OUT = '198.51.100.9';
const row = (range = '203.0.113.0/24', keys = false) => [{ account_id: 'a', enabled: true, apply_to_api_keys: keys, entries: [{ range, label: '' }] }];
beforeEach(() => {
  h.query.mockReset();
  clearIpAllowlistForTests();
  vi.stubEnv('IP_ALLOWLIST_ENABLED', 'true');
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('allowed addresses', () => {
  it('needs both switches, exactly "true": its own and the one that records the X-Real-IP check', () => {
    expect(ipAllowlistEnabled({ IP_ALLOWLIST_ENABLED: 'true', RATE_LIMIT_REAL_IP_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE']) {
      expect(ipAllowlistEnabled({ IP_ALLOWLIST_ENABLED: value, RATE_LIMIT_REAL_IP_ENABLED: 'true' })).toBe(false);
      expect(ipAllowlistEnabled({ IP_ALLOWLIST_ENABLED: 'true', RATE_LIMIT_REAL_IP_ENABLED: value })).toBe(false);
    }
  });
  it.each(['IP_ALLOWLIST_ENABLED', 'RATE_LIMIT_REAL_IP_ENABLED'])('without %s nothing is read and everyone passes', async (name) => {
    vi.stubEnv(name, '');
    const tx = { $queryRaw: h.query };
    expect(await ipAllowedForSession('a', null)).toBe(true);
    expect(await ipAllowedForApiKey('a', null)).toBe(true);
    expect((await accountsRefusingIp(tx, ['a'], null)).size).toBe(0);
    expect(h.query).not.toHaveBeenCalled();
  });
  it('reads a workspace once a minute, also when it has no list', async () => {
    vi.useFakeTimers();
    h.query.mockResolvedValueOnce(row()).mockResolvedValueOnce([]);
    expect([await ipAllowedForSession('a', IN), await ipAllowedForSession('a', OUT), await ipAllowedForSession('a', null)]).toEqual([true, false, false]);
    expect(h.query).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(await ipAllowedForSession('a', OUT)).toBe(true);
    expect(await ipAllowedForSession('a', OUT)).toBe(true);
    expect(h.query).toHaveBeenCalledTimes(2);
  });
  it('requests at the same moment share one query', async () => {
    h.query.mockResolvedValue(row());
    expect(await Promise.all([ipAllowedForSession('a', IN), ipAllowedForSession('a', OUT), ipAllowedForApiKey('a', OUT)])).toEqual([true, false, true]);
    expect(h.query).toHaveBeenCalledTimes(1);
  });
  it('a failed read lets nobody in and is tried again', async () => {
    h.query.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(row());
    await expect(ipAllowedForSession('a', IN)).rejects.toThrow('down');
    expect(await ipAllowedForSession('a', IN)).toBe(true);
  });
  it('a change applies at once, and a read that began before it does not bring the old list back', async () => {
    let finish!: (rows: unknown) => void;
    h.query.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce(row('198.51.100.0/24'));
    const old = ipAllowedForSession('a', IN);
    forgetIpAllowlist('a');
    expect(await ipAllowedForSession('a', OUT)).toBe(true);
    finish(row());
    expect(await old).toBe(true);
    expect(await ipAllowedForSession('a', IN)).toBe(false);
    expect(h.query).toHaveBeenCalledTimes(2);
  });
  it('covers API keys only when the owner chose that', async () => {
    h.query.mockResolvedValueOnce(row()).mockResolvedValueOnce(row('203.0.113.0/24', true));
    expect(await ipAllowedForApiKey('a', OUT)).toBe(true);
    forgetIpAllowlist('a');
    expect([await ipAllowedForApiKey('a', OUT), await ipAllowedForApiKey('a', IN), await ipAllowedForApiKey('a', null)]).toEqual([false, true, false]);
  });
  it('is asked only where a staff session or an API key is checked, never on public pages or webhooks', () => {
    const users = execFileSync('git', ['grep', '--untracked', '-lwE', 'ipAllowedForSession|ipAllowedForApiKey|accountsRefusingIp', '--', 'src'], { encoding: 'utf8' })
      .trim().split('\n').filter((file) => !/\.test\.tsx?$/.test(file)).sort();
    // The hand-off route and the callbacks of its integrations act for the member who asked for the address in the phone app, so they count as their session.
    expect(users).toEqual(['src/app/api/mobile/handoff/complete/route.ts', 'src/lib/auth/api-context.ts', 'src/lib/auth/ip-allowlist.ts', 'src/lib/auth/service.ts', 'src/lib/auth/session.ts', 'src/lib/mobile/handoff-callback.ts']);
  });
});
