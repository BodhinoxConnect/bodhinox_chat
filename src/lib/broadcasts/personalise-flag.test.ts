import { expect, it } from 'vitest';
import { campaignFallbackValuesEnabled, campaignMediaPerPersonEnabled } from './personalise-flag';

it('is on only for exactly "true", each switch on its own', () => {
  for (const value of [undefined, '', 'false', '1', 'TRUE', ' true']) {
    expect(campaignFallbackValuesEnabled({ CAMPAIGN_FALLBACK_VALUES_ENABLED: value })).toBe(false);
    expect(campaignMediaPerPersonEnabled({ CAMPAIGN_MEDIA_PER_PERSON_ENABLED: value })).toBe(false);
  }
  const fallback = { CAMPAIGN_FALLBACK_VALUES_ENABLED: 'true' }, media = { CAMPAIGN_MEDIA_PER_PERSON_ENABLED: 'true' };
  expect([campaignFallbackValuesEnabled(fallback), campaignMediaPerPersonEnabled(fallback)]).toEqual([true, false]);
  expect([campaignFallbackValuesEnabled(media), campaignMediaPerPersonEnabled(media)]).toEqual([false, true]);
});
