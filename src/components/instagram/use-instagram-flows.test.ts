import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }));

import { defaultRepliesFor, flowInstagramAccount, type InstagramFlowSummary } from './use-instagram-flows';

const SHOP = '11111111-1111-4111-8111-111111111111';
const STUDIO = '22222222-2222-4222-8222-222222222222';
const flow = (id: string, account?: string, over: Partial<InstagramFlowSummary> = {}): InstagramFlowSummary => ({
  id, name: id, status: 'active', trigger_type: 'default_reply', channel_scope: 'instagram',
  trigger_config: account ? { frequency: 'every_time', instagram_account_id: account } : { frequency: 'every_time' }, ...over,
});
const flows = [flow('all'), flow('shop', SHOP), flow('studio', STUDIO), flow('old', undefined, { status: 'archived' }),
  flow('kw', undefined, { trigger_type: 'keyword' })];
const ids = (list: InstagramFlowSummary[]) => list.map((f) => f.id);

describe('Default reply page list', () => {
  it('lists every default reply with zero or one account, as before', () => {
    expect(ids(defaultRepliesFor(flows, 0, null))).toEqual(['all', 'shop', 'studio']);
    expect(ids(defaultRepliesFor(flows, 1, SHOP))).toEqual(['all', 'shop', 'studio']);
  });

  it('lists the edited account\'s own reply with two or more, and the workspace-wide one for "All accounts"', () => {
    expect(ids(defaultRepliesFor(flows, 2, SHOP))).toEqual(['shop']);
    expect(ids(defaultRepliesFor(flows, 2, null))).toEqual(['all']);
  });

  it('reads the account only from a non-empty string', () => {
    expect(flowInstagramAccount({ trigger_config: { instagram_account_id: SHOP } })).toBe(SHOP);
    expect(flowInstagramAccount({ trigger_config: { instagram_account_id: '' } })).toBeNull();
    expect(flowInstagramAccount({ trigger_config: null })).toBeNull();
    expect(flowInstagramAccount({})).toBeNull();
  });
});
