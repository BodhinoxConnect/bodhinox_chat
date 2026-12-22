import { describe, expect, it } from 'vitest';
import { campaignOrganiseEnabled } from './organise-flag';

describe('CAMPAIGN_ORGANISE_ENABLED', () => {
  it('is on only for exactly "true"', () => {
    expect(campaignOrganiseEnabled({ CAMPAIGN_ORGANISE_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', 'true ', '1', 'yes', 'false'])
      expect(campaignOrganiseEnabled({ CAMPAIGN_ORGANISE_ENABLED: value })).toBe(false);
  });
});
