import { describe, expect, it } from 'vitest';

import { estimateFromRates } from '@/lib/analytics/message-costs';
import { statusPricing } from './status-pricing';

describe('status webhook pricing', () => {
  it("keeps Meta's category, type and billable flag, lowercased", () => {
    expect(statusPricing({ billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' }))
      .toEqual({ category: 'marketing', type: 'regular', billable: true });
    expect(statusPricing({ billable: false, pricing_model: 'PMP', type: 'FREE_ENTRY_POINT', category: 'Service' }))
      .toEqual({ category: 'service', type: 'free_entry_point', billable: false });
    // Optimised marketing delivery (v1.4-e).
    expect(statusPricing({ billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing_lite' }))
      .toEqual({ category: 'marketing_lite', type: 'regular', billable: true });
  });

  it("keeps Meta's detailed reason when it is valid, and has no such field otherwise (backlog 318)", () => {
    const free = { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service' };
    expect(statusPricing({ ...free, subtype: 'FREE_TIER' })).toEqual({ category: 'service', type: 'free_customer_service', billable: false, subtype: 'free_tier' });
    for (const subtype of [undefined, null, 7, {}, '', 'free tier', "x'; --", 'x'.repeat(41)])
      expect(Object.keys(statusPricing({ ...free, subtype })!)).toEqual(['category', 'type', 'billable']);
  });

  it('stores nothing without a valid category, and drops odd values', () => {
    expect(statusPricing(undefined)).toBeNull();
    expect(statusPricing({ billable: true, type: 'regular' })).toBeNull();
    expect(statusPricing({ category: "x'; DROP TABLE messages; --" })).toBeNull();
    expect(statusPricing({ category: 'utility', type: 42, billable: 'yes' })).toEqual({ category: 'utility', type: null, billable: null });
  });
});

describe('own 30-day Meta rate estimate', () => {
  it("prices each country at its own rate, else the category's overall rate, in the busiest currency", () => {
    const rows = [
      { country: 'IN', currency: 'INR', volume: 100, cost: 80 },
      { country: 'BR', currency: 'INR', volume: 100, cost: 520 },
      { country: 'US', currency: 'USD', volume: 10, cost: 2.5 },
    ];
    // IN 0.8 x 10 + BR 5.2 x 1 + GB at the overall INR rate (600 / 200 = 3) x 2.
    expect(estimateFromRates(rows, { IN: 10, BR: 1, GB: 2, ZZ: 0 })).toEqual({ currency: 'INR', total: 19.2, pricedRecipients: 13, days: 30 });
    expect(estimateFromRates([], { IN: 10 })).toBeNull();
  });
});
