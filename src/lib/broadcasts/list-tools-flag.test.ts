import { expect, it } from 'vitest';
import { campaignListToolsEnabled } from './list-tools-flag';

it('is on only for exactly "true"', () => {
  expect(campaignListToolsEnabled({ CAMPAIGN_LIST_TOOLS_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'false', 'TRUE', '1', ' true'])
    expect(campaignListToolsEnabled({ CAMPAIGN_LIST_TOOLS_ENABLED: value })).toBe(false);
});
