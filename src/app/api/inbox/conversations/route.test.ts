// GET /api/inbox/conversations: the extra list filters (v3.0-b) reach the list query only while the switch is on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ list: vi.fn(), match: vi.fn(), count: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async () => ({ userId: 'u1', accountId: 'a1', role: 'agent' }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: true }),
}));
vi.mock('@/lib/inbox/conversation-list', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/conversation-list')>()),
  listInboxConversations: h.list, matchInboxConversations: h.match, countInboxConversations: h.count,
}));

import { GET } from './route';

const CAMPAIGN = '11111111-1111-4111-8111-111111111111', FIELD = '22222222-2222-4222-8222-222222222222';
const FILTERS = `filter=open&lm_from=2027-03-01&lm_to=2027-03-07&campaign=${CAMPAIGN}&cf=${FIELD}&cf_op=contains&cf_v=pune&last_by=team`;
const ON = { lastFrom: '2027-03-01', lastTo: '2027-03-07', campaign: CAMPAIGN, customField: { id: FIELD, op: 'contains', value: 'pune' }, lastReplyBy: 'team' };
const OFF = { lastFrom: null, lastTo: null, campaign: null, customField: null, lastReplyBy: null };
const get = (query: string) => GET(new Request(`http://localhost/api/inbox/conversations?${query}`));

beforeEach(() => {
  h.list.mockResolvedValue({ conversations: [], nextCursor: null });
  h.match.mockResolvedValue({ conversations: [], removedIds: [], overflow: false });
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/inbox/conversations', () => {
  it.each([['true', ON], ['', OFF]])('INBOX_FILTERS_V2_ENABLED=%j decides the filters of the page and of the realtime check', async (flag, expected) => {
    vi.stubEnv('INBOX_FILTERS_V2_ENABLED', flag);
    expect((await get(FILTERS)).status).toBe(200);
    expect(h.list.mock.calls[0][1]).toMatchObject({ filter: 'open', ...expected });
    expect((await get(`${FILTERS}&ids=${FIELD}`)).status).toBe(200);
    expect(h.match.mock.calls[0][1]).toMatchObject({ filter: 'open', ...expected });
  });
});
