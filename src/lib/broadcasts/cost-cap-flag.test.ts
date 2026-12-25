import { describe, expect, it } from 'vitest';
import { templateRateCategory } from '@/lib/analytics/campaign-cost';
import { campaignCostCapEnabled, costRateCategory } from './cost-cap-flag';

describe('the campaign cost cap switch', () => {
  it('is on only for exactly "true"', () => {
    expect(campaignCostCapEnabled({ CAMPAIGN_COST_CAP_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true', 'false']) expect(campaignCostCapEnabled({ CAMPAIGN_COST_CAP_ENABLED: value })).toBe(false);
  });
});

describe('costRateCategory', () => {
  it('prices a template in the same category as the campaign cost card', () => {
    for (const category of ['Utility', 'UTILITY', 'Authentication', 'Marketing', 'other', '', null, undefined])
      expect(costRateCategory(category)).toBe(templateRateCategory(category));
    expect(costRateCategory('Utility')).toBe('utility');
    expect(costRateCategory('other')).toBe('marketing');
  });
});
