import { expect, it, vi } from 'vitest';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch: fetch }));
import { tellCustomerTyping } from './customer-typing-ping';

it('asks at most every 20 seconds for a chat, also after another chat, and ignores a failure', async () => {
  fetch.mockRejectedValue(new Error('offline'));
  for (const [id, at] of [['a', 0], ['a', 19_999], ['b', 5_000], ['a', 19_000], ['a', 20_000]] as const) tellCustomerTyping(id, at);
  await Promise.resolve();
  expect(fetch.mock.calls).toEqual(['a', 'b', 'a'].map((id) => [`/api/conversations/${id}/typing`, { method: 'POST' }]));
});
