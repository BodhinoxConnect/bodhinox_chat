import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ old: vi.fn(), v2: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async () => ({ userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: 'agent' }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_context: unknown, run: (tx: unknown) => unknown) => run({}) }));
vi.mock('@/lib/inbox/conversation-actions', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/conversation-actions')>()), exportConversation: h.old,
}));
vi.mock('@/lib/inbox/chat-export', async (original) => ({ ...(await original<typeof import('@/lib/inbox/chat-export')>()), exportConversationV2: h.v2 }));

import { ChatExportError } from '@/lib/inbox/chat-export';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const ID = '33333333-3333-4333-8333-333333333333';
const get = (query = '') => GET(new Request(`http://x/api/conversations/${ID}/export${query}`), { params: Promise.resolve({ id: ID }) });
beforeEach(() => {
  __resetRateLimitForTests();
  h.old.mockResolvedValue({ csv: '"Time"\r\n', fileName: 'ravi.csv' });
  h.v2.mockResolvedValue({ bytes: new Uint8Array([80, 75]), fileName: 'ravi.xlsx', contentType: 'application/x-test' });
});
afterEach(() => { vi.unstubAllEnvs(); });

it.each(['', 'TRUE'])('sends the CSV of before and ignores every parameter while the switch is %j', async (flag) => {
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', flag);
  const res = await get('?format=xlsx&from=2026-11-01&to=nonsense');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
  expect(await res.text()).toBe('"Time"\r\n');
  expect(h.old).toHaveBeenCalledTimes(1);
  expect(h.v2).not.toHaveBeenCalled();
});

it('passes the choices on while it is on, and defaults to CSV', async () => {
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
  const res = await get('?format=xlsx&from=2026-11-01');
  expect(h.v2.mock.calls[0].slice(2)).toEqual([ID, { format: 'xlsx', from: '2026-11-01', to: null }]);
  expect(Object.fromEntries(res.headers)).toMatchObject({
    'content-type': 'application/x-test', 'content-disposition': 'attachment; filename="ravi.xlsx"',
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
  });
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([80, 75]);
  await get();
  expect(h.v2.mock.calls[1][3]).toEqual({ format: 'csv', from: null, to: null });
  expect(h.old).not.toHaveBeenCalled();
});

it.each([['too_large', 409], ['invalid_request', 400], ['not_found', 404]] as const)('answers %s with %i', async (code, status) => {
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
  h.v2.mockRejectedValue(new ChatExportError(code));
  const res = await get();
  expect([res.status, await res.json()]).toEqual([status, { error: code }]);
});
