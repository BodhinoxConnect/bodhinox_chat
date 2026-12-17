import { describe, expect, it } from 'vitest';
import { contactShopStatsEnabled } from './shop-stats-config';

describe('contactShopStatsEnabled', () => {
  it("is on only for exactly 'true'", () => {
    expect(contactShopStatsEnabled({ CONTACT_SHOP_STATS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', 'true ', '1', 'false'])
      expect(contactShopStatsEnabled({ CONTACT_SHOP_STATS_ENABLED: value }), String(value)).toBe(false);
  });
});
