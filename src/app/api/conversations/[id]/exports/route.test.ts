import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'agent', csrfPass: true, session: vi.fn(), request: vi.fn() }));
// The real check is used, except where a test lets the request through.
vi.mock('@/lib/auth/session', async (original) => {
  const real = await original<typeof import('@/lib/auth/session')>();
  return { ...real, requireSession: h.session, assertMutation: vi.fn(async (...args: Parameters<typeof real.assertMutation>) => (h.csrfPass ? undefined : real.assertMutation(...args))) };
});
vi.mock('@/lib/inbox/chat-export', async (original) => ({ ...(await original<typeof import('@/lib/inbox/chat-export')>()), requestChatExport: h.request }));

import { ChatExportError } from '@/lib/inbox/chat-export';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { assertMutation } from '@/lib/auth/session';
import { ForbiddenError } from '@/lib/auth/errors';
import { POST } from './route';

const ID = '33333333-3333-4333-8333-333333333333';
const post = (body: unknown, raw?: string) => POST(new Request(`http://x/api/conversations/${ID}/exports`, {
  method: 'POST', headers: { origin: 'https://evil.test' }, body: raw ?? JSON.stringify(body),
}), { params: Promise.resolve({ id: ID }) });

beforeEach(() => {
  __resetRateLimitForTests();
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
  h.role = 'agent';
  h.csrfPass = true;
  h.session.mockImplementation(async () => ({ userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' }));
  h.request.mockResolvedValue({ id: 'e1', status: 'queued' });
});
afterEach(() => { vi.unstubAllEnvs(); });

it('is 404 while the switch is off, before the session is read', async () => {
  vi.stubEnv('CHAT_EXPORT_V2_ENABLED', '');
  expect((await post({ format: 'csv' })).status).toBe(404);
  expect(h.session).not.toHaveBeenCalled();
});

it('answers 202 once the request is recorded', async () => {
  const body = { format: 'xlsx', from: '2026-11-01', to: '2026-11-02', media: true, email: true };
  const res = await post(body);
  expect([res.status, await res.json()]).toEqual([202, { export: { id: 'e1', status: 'queued' } }]);
  expect(h.request.mock.calls[0].slice(1)).toEqual([ID, body]);
});

it('refuses a request from another site or without the CSRF token', async () => {
  h.csrfPass = false;
  expect((await post({ format: 'csv' })).status).toBeGreaterThanOrEqual(401);
  expect(assertMutation).toHaveBeenCalled();
  expect(h.request).not.toHaveBeenCalled();
});

it('refuses a viewer', async () => {
  h.role = 'viewer';
  expect((await post({ format: 'csv' })).status).toBe(new ForbiddenError().status);
  expect(h.request).not.toHaveBeenCalled();
});

it('takes no address, no unknown key and nothing but a small JSON object', async () => {
  for (const res of [await post({ format: 'csv', to_email: 'x@example.test' }), await post([]), await post(null), await post(null, '{'), await post({ format: 'x'.repeat(3000) })])
    expect([res.status, await res.json()]).toEqual([400, { error: 'invalid_request' }]);
  expect(h.request).not.toHaveBeenCalled();
});

it('allows 10 a minute', async () => {
  for (let i = 0; i < 10; i++) expect((await post({ format: 'csv' })).status).toBe(202);
  expect((await post({ format: 'csv' })).status).toBe(429);
});

it.each([['too_many_pending', 429], ['storage_not_configured', 503], ['email_unavailable', 400], ['not_found', 404]] as const)('answers %s with %i', async (code, status) => {
  h.request.mockRejectedValue(new ChatExportError(code));
  const res = await post({ format: 'csv' });
  expect([res.status, await res.json()]).toEqual([status, { error: code }]);
});
