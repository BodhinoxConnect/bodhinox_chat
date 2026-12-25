import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { account, cards, overview } = vi.hoisted(() => ({ account: vi.fn(), cards: vi.fn(), overview: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<object>()), getCurrentAccount: account }));
vi.mock('@/lib/audience/segments', () => ({ segmentCards: cards }));
vi.mock('@/lib/commerce/rfm', () => ({ rfmOverview: overview }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));

import { UnauthorizedError } from '@/lib/auth/account';
import { GET } from './route';

const ACCOUNT = '00000000-0000-4000-8000-0000000000aa';
const as = (role: string) => account.mockResolvedValue({ accountId: ACCOUNT, userId: '00000000-0000-4000-8000-0000000000bb', role });
const rfm = { refreshed_at: null, groups: [] };

describe('GET /api/segments/overview', () => {
  beforeEach(() => {
    cards.mockReset().mockResolvedValue([{ id: 's1' }]);
    overview.mockReset().mockResolvedValue(rfm);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('answers exactly as before while RFM_SEGMENTS_ENABLED is off', async () => {
    vi.stubEnv('RFM_SEGMENTS_ENABLED', '');
    as('owner');
    const res = await GET();
    expect(await res.text()).toBe('{"segments":[{"id":"s1"}]}');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(overview).not.toHaveBeenCalled();
  });
  it('adds the groups for an agent, and null for a viewer without reading them', async () => {
    vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true');
    as('agent');
    const res = await GET();
    expect(await res.json()).toEqual({ segments: [{ id: 's1' }], rfm });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(overview).toHaveBeenCalledWith({}, ACCOUNT);
    overview.mockClear();
    as('viewer');
    expect(await (await GET()).json()).toEqual({ segments: [{ id: 's1' }], rfm: null });
    expect(overview).not.toHaveBeenCalled();
  });
  it('says the audience tools are on (v3.1-b) to agents and above only', async () => {
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true');
    as('agent');
    expect(await (await GET()).text()).toBe('{"segments":[{"id":"s1"}],"audience_tools":true}');
    as('viewer');
    expect(await (await GET()).text()).toBe('{"segments":[{"id":"s1"}]}');
  });
  it('refuses a caller without a session', async () => {
    vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true');
    account.mockRejectedValue(new UnauthorizedError());
    expect((await GET()).status).toBe(401);
    expect(cards).not.toHaveBeenCalled();
  });
});
