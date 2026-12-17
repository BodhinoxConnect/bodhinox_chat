import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: query }) }));
import { clearShopDomainCacheForTests, domainShop, forgetShopDomain, handleDomain, SHOP_DOMAIN_CACHE_MAX, SHOP_DOMAIN_CACHE_MS } from './shop-domain-lookup';

describe('shop address lookups (v1.4-f)', () => {
  beforeEach(() => { vi.useFakeTimers(); clearShopDomainCacheForTests(); query.mockReset().mockResolvedValue([{ account_id: 'a1', handle: 'ayur' }]); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps an answer for 60 seconds, a "no" included', async () => {
    expect(await domainShop('shop.brand.com')).toEqual({ accountId: 'a1', handle: 'ayur' });
    await domainShop('shop.brand.com');
    expect(query).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SHOP_DOMAIN_CACHE_MS + 1);
    query.mockResolvedValue([]);
    expect(await domainShop('shop.brand.com')).toBeNull();
    expect(await domainShop('shop.brand.com')).toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('counts the 60 seconds from the question, so a slow answer does not live longer', async () => {
    let answer!: (rows: unknown[]) => void;
    query.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const slow = domainShop('shop.brand.com');
    vi.advanceTimersByTime(40_000);
    answer([{ account_id: 'a1', handle: 'ayur' }]);
    expect(await slow).not.toBeNull();
    query.mockResolvedValue([]);
    vi.advanceTimersByTime(20_001);
    expect(await domainShop('shop.brand.com')).toBeNull();
  });

  it('asks once for visitors who arrive together, and never keeps an error', async () => {
    query.mockRejectedValueOnce(new Error('down'));
    const both = await Promise.allSettled([handleDomain('ayur'), handleDomain('ayur')]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(query).toHaveBeenCalledTimes(1);
    query.mockResolvedValue([{ hostname: 'shop.brand.com' }]);
    expect(await handleDomain('ayur')).toBe('shop.brand.com');
  });

  it('forgets both directions, also an answer that is still on its way', async () => {
    await domainShop('shop.brand.com');
    let answer!: (rows: unknown[]) => void;
    query.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const stale = handleDomain('ayur');
    forgetShopDomain('shop.brand.com', 'ayur');
    answer([{ hostname: 'shop.brand.com' }]);
    expect(await stale).toBe('shop.brand.com');
    query.mockResolvedValue([]);
    expect(await handleDomain('ayur')).toBeNull();
    expect(await domainShop('shop.brand.com')).toBeNull();
  });

  it('holds a limited number of addresses', async () => {
    await domainShop('first.brand.com');
    for (let i = 0; i < SHOP_DOMAIN_CACHE_MAX; i++) await domainShop(`s${i}.brand.com`);
    query.mockClear();
    await domainShop(`s${SHOP_DOMAIN_CACHE_MAX - 1}.brand.com`);
    expect(query).not.toHaveBeenCalled();
    await domainShop('first.brand.com');
    expect(query).toHaveBeenCalledTimes(1);
  });
});
