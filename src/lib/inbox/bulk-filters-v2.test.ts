// v3.0-b: a bulk action on "every matching conversation" never runs on a filter this server would ignore.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ matching: vi.fn<(...args: unknown[]) => Promise<string[]>>(async () => []) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock('./conversation-list', () => ({ matchingConversationIds: h.matching }));

import { bulkConversationAction } from './bulk-actions';

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' as const };
const run = (query: string) => bulkConversationAction(ctx, { action: { type: 'resolve' }, target: { query } });
const FIELD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

beforeEach(() => { h.matching.mockClear(); });
afterEach(() => { vi.unstubAllEnvs(); });

it('refuses a query with a new filter while the switch is off, before looking for chats', async () => {
  vi.stubEnv('INBOX_FILTERS_V2_ENABLED', '');
  for (const query of ['lm_from=2027-01-01', 'filter=blocked', 'campaign=any', `cf=${FIELD}&cf_op=set`, 'filter=open&last_by=team'])
    await expect(run(query), query).rejects.toMatchObject({ code: 'invalid_request' });
  expect(h.matching).not.toHaveBeenCalled();
  await run('filter=open');
  expect(h.matching).toHaveBeenCalledTimes(1);
});

it('refuses a channel that is switched off, before looking for chats, never acting on every channel', async () => {
  vi.stubEnv('WEBCHAT_ENABLED', '');
  vi.stubEnv('MESSENGER_ENABLED', '');
  for (const query of ['channel=messenger', 'channel=webchat', 'filter=open&channel=messenger', 'channel=sms'])
    await expect(run(query), query).rejects.toMatchObject({ code: 'invalid_request' });
  expect(h.matching).not.toHaveBeenCalled();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('MESSENGER_ENABLED', 'true');
  for (const channel of ['messenger', 'webchat', 'whatsapp', 'instagram']) await run(`channel=${channel}`);
  expect(h.matching.mock.calls.map((call) => (call[2] as { channel: string }).channel)).toEqual(['messenger', 'webchat', 'whatsapp', 'instagram']);
});

it('passes the new filters on while it is on', async () => {
  vi.stubEnv('INBOX_FILTERS_V2_ENABLED', 'true');
  await run(`lm_from=2027-01-01&cf=${FIELD}&cf_v=Pune&last_by=team`);
  expect(h.matching.mock.calls[0][2]).toMatchObject({
    lastFrom: '2027-01-01', lastTo: null, campaign: null, customField: { id: FIELD, op: 'is', value: 'Pune' }, lastReplyBy: 'team',
  });
});
