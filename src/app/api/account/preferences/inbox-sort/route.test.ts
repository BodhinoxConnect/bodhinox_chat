import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ account: vi.fn() }));
vi.mock('@/lib/auth/account', () => ({ getCurrentAccount: h.account, toErrorResponse: () => Response.json({}, { status: 500 }) }));

import { GET, PUT } from './route';

afterEach(() => vi.unstubAllEnvs());

// Reading, saving, refusals and tenancy: src/lib/inbox/chat-tools-read.integration.test.ts.
it('answers 404 before any other work while the switch is off', async () => {
  vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', '');
  const put = new Request('http://x/api/account/preferences/inbox-sort', { method: 'PUT', body: '{"sort":"open"}' });
  for (const res of [await GET(), await PUT(put)]) expect([res.status, await res.json()]).toEqual([404, { error: 'not_found' }]);
  expect(h.account).not.toHaveBeenCalled();
});
