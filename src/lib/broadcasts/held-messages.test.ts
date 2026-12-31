import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/tenant', () => ({ withTenant: vi.fn() }));

import { campaignHeldEnabled, campaignSendResult, heldDrop } from './held-messages';

afterEach(() => vi.unstubAllEnvs());

describe('messages Meta holds (backlog 70 b)', () => {
  it('is on only with exactly "true"', () => {
    expect(campaignHeldEnabled({ CAMPAIGN_HELD_ENABLED: 'true' })).toBe(true);
    for (const value of ['', 'TRUE', '1', undefined]) expect(campaignHeldEnabled({ CAMPAIGN_HELD_ENABLED: value })).toBe(false);
  });

  it('keeps since when for a held message only, and nothing of it with the switch off', () => {
    vi.stubEnv('CAMPAIGN_HELD_ENABLED', 'true');
    expect(campaignSendResult({ messageId: 'm', route: 'marketing_api' })).toEqual({ messageId: 'm', route: 'marketing_api' });
    expect(campaignSendResult({ messageId: 'm', held: true })).toEqual({ messageId: 'm', heldAt: expect.stringMatching(/^\d{4}-.*Z$/) });
    vi.stubEnv('CAMPAIGN_HELD_ENABLED', '');
    expect(campaignSendResult({ messageId: 'm', held: true })).toEqual({ messageId: 'm' });
  });

  it('names a drop only for the two codes, and only while on', () => {
    vi.stubEnv('CAMPAIGN_HELD_ENABLED', 'true');
    expect(heldDrop(132015)).toMatchObject({ code: -132015 });
    expect(heldDrop(135000)).toMatchObject({ code: -135000 });
    for (const code of [132016, 131049, 0, null, undefined]) expect(heldDrop(code)).toBeNull();
    vi.stubEnv('CAMPAIGN_HELD_ENABLED', '');
    expect(heldDrop(135000)).toBeNull();
  });
});
