import { afterEach, describe, expect, it, vi } from 'vitest';
import { campaignFailureTagEnabled, campaignFailureTagPublicEnabled } from './failure-tag-flag';

afterEach(() => vi.unstubAllEnvs());

describe('the campaign failure tag switch', () => {
  it('is on only for exactly "true"', () => {
    expect(campaignFailureTagEnabled({ CAMPAIGN_FAILURE_TAG_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true']) expect(campaignFailureTagEnabled({ CAMPAIGN_FAILURE_TAG_ENABLED: value })).toBe(false);
  });

  it('has its own browser switch', () => {
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
    expect(campaignFailureTagPublicEnabled()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
    expect(campaignFailureTagPublicEnabled()).toBe(true);
  });
});
