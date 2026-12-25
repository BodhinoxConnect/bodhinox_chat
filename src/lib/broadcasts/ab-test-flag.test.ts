import { afterEach, describe, expect, it, vi } from 'vitest';
import { campaignAbTestEnabled, campaignAbTestPublicEnabled } from './ab-test-flag';

describe('the A/B test switches', () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each([[undefined, false], ['', false], ['1', false], ['TRUE', false], ['true ', false], ['true', true]])('%j -> %s', (value, on) => {
    expect(campaignAbTestEnabled({ CAMPAIGN_AB_TEST_ENABLED: value })).toBe(on);
    vi.stubEnv('NEXT_PUBLIC_CAMPAIGN_AB_TEST_ENABLED', value);
    expect(campaignAbTestPublicEnabled()).toBe(on);
  });
});
