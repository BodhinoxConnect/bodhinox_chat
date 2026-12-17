import { describe, expect, it } from 'vitest';
import { shapeShopStats } from './commerce-summary';
import { SHOP_STATS_MAX_ORDERS } from './shop-stats-config';

const row = (over: Partial<Parameters<typeof shapeShopStats>[0]> = {}) => ({
  scanned: 1, orders: 1, first_at: new Date('2026-01-01T10:00:00Z'), last_at: new Date('2026-01-01T10:00:00Z'),
  spend: [{ currency: 'INR', orders: 1, net_minor: '10000' }], categories: [], ...over,
});

describe('shapeShopStats', () => {
  it('gives no buying rhythm for one order', () => {
    expect(shapeShopStats(row())).toEqual({
      orders: 1, capped: false, first_order_at: '2026-01-01T10:00:00.000Z', last_order_at: '2026-01-01T10:00:00.000Z',
      avg_days_between: null, spend: [{ currency: 'INR', orders: 1, net_minor: 10000, avg_minor: 10000 }], categories: [],
    });
  });

  it('averages the days between orders', () => {
    expect(shapeShopStats(row({ scanned: 3, orders: 3, last_at: new Date('2026-01-21T10:00:00Z') })).avg_days_between).toBe(10);
  });

  it('turns text sums into numbers and rounds the average per currency', () => {
    expect(shapeShopStats(row({ spend: [
      { currency: 'INR', orders: 3, net_minor: '9007199254740' }, { currency: 'USD', orders: 3, net_minor: '200' },
    ] })).spend).toEqual([
      { currency: 'INR', orders: 3, net_minor: 9007199254740, avg_minor: 3002399751580 },
      { currency: 'USD', orders: 3, net_minor: 200, avg_minor: 67 },
    ]);
  });

  it('is capped only past the limit', () => {
    expect(shapeShopStats(row({ scanned: SHOP_STATS_MAX_ORDERS })).capped).toBe(false);
    expect(shapeShopStats(row({ scanned: SHOP_STATS_MAX_ORDERS + 1 })).capped).toBe(true);
  });

  it('is empty without paid orders', () => {
    expect(shapeShopStats({ scanned: 0, orders: 0, first_at: null, last_at: null, spend: [], categories: [] })).toEqual({
      orders: 0, capped: false, first_order_at: null, last_order_at: null, avg_days_between: null, spend: [], categories: [],
    });
  });
});
