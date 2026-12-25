import { afterEach, describe, expect, it, vi } from 'vitest';

const { account, ready } = vi.hoisted(() => ({ account: vi.fn(), ready: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<object>()), getCurrentAccount: account }));
vi.mock('@/lib/audience/segments', () => ({ listSegments: async () => [{ id: 's1' }], createSegment: vi.fn() }));
vi.mock('@/lib/commerce/rfm', () => ({ rfmReady: ready }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));

import { GET } from './route';

const body = async (role: string, on: string, scored: boolean) => {
  vi.stubEnv('RFM_SEGMENTS_ENABLED', on);
  account.mockResolvedValue({ accountId: '00000000-0000-4000-8000-0000000000aa', userId: '00000000-0000-4000-8000-0000000000bb', role });
  ready.mockReset().mockResolvedValue(scored);
  return (await GET()).text();
};

describe('GET /api/segments', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('answers exactly as before, without a read, while RFM_SEGMENTS_ENABLED is off', async () => {
    expect(await body('owner', '', true)).toBe('{"segments":[{"id":"s1"}]}');
    expect(ready).not.toHaveBeenCalled();
  });
  it('says the best-customer groups can be used only once calculated, and never to a viewer', async () => {
    expect(await body('agent', 'true', true)).toBe('{"segments":[{"id":"s1"}],"rfm_ready":true}');
    expect(await body('agent', 'true', false)).toBe('{"segments":[{"id":"s1"}]}');
    expect(await body('viewer', 'true', true)).toBe('{"segments":[{"id":"s1"}]}');
  });
  it('says the audience tools are on (v3.1-b) to agents and above only', async () => {
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true');
    expect(await body('agent', '', false)).toBe('{"segments":[{"id":"s1"}],"audience_tools":true}');
    expect(await body('viewer', '', false)).toBe('{"segments":[{"id":"s1"}]}');
  });
});
