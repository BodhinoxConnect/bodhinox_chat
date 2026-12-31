// A link's assignment target, and that nothing is asked of the database where a link cannot assign. The assignment itself
// runs on PostgreSQL in assign.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TenantTransaction } from '@/lib/db/tenant';
import { assignFromChatLink, parseLinkAssignTo } from './assign';

const ID = '3333333A-3333-4333-8333-333333333333';

describe('parseLinkAssignTo', () => {
  it('takes one member or one team, ids lower-cased', () => {
    expect(parseLinkAssignTo({ mode: 'member', user_id: ID })).toEqual({ mode: 'member', user_id: ID.toLowerCase() });
    expect(parseLinkAssignTo({ mode: 'team', team_id: ID })).toEqual({ mode: 'team', team_id: ID.toLowerCase() });
  });

  it.each([[null], [undefined], ['member'], [[]], [{}], [{ mode: 'member' }], [{ mode: 'member', team_id: ID }], [{ mode: 'team', team_id: 'x' }],
    [{ mode: 'round_robin', user_ids: [ID] }]])('refuses %j', (value) => { expect(parseLinkAssignTo(value)).toBeNull(); });
});

describe('assignFromChatLink', () => {
  beforeEach(() => { vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([['', 'whatsapp'], ['1', 'whatsapp'], ['true', 'instagram'], ['true', 'webchat'], ['true', null]])(
    'asks nothing with the switch %j on %s', async (flag, channel) => {
      vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', flag);
      const tx = { $queryRaw: vi.fn(), $executeRaw: vi.fn() };
      for (const phase of ['message', 'routing'] as const)
        expect(await assignFromChatLink(tx as unknown as TenantTransaction, { accountId: ID, conversationId: ID, messageId: ID, conversation: { channel, messenger_page_id: null }, phase })).toBeNull();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
});
