// PUT /api/notifications/sound (v3.0-g): off with the switch before the session is read, any member saves their own,
// bodies are validated, saving is rate limited. Real RLS: src/lib/notifications/member-alert-defaults.integration.test.ts.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ account: vi.fn(), save: vi.fn(), mutation: vi.fn(), resolve: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: vi.fn(), resolveSession: h.resolve, resolveEnrollmentSession: async () => null, assertMutation: h.mutation,
}));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: h.account,
  toErrorResponse: (error: { status?: number }) => Response.json({ error: 'Denied' }, { status: error.status ?? 500 }),
}));
vi.mock('@/lib/notifications/message-sound', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/message-sound')>()), saveMessageSound: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { PUT } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError } from '@/lib/auth/errors';

const put = (body: unknown) => PUT(new Request('http://x/api/notifications/sound', { method: 'PUT', body: JSON.stringify(body) }));
const sound = { enabled: true, volume: 40 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('MESSAGE_SOUND_ENABLED', 'true');
  h.account.mockResolvedValue({ accountId: 'a', userId: 'u', role: 'viewer' });
  h.save.mockImplementation(async (_tenant: unknown, value: unknown) => value);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('PUT /api/notifications/sound', () => {
  it.each(['', 'TRUE'])('answers 404 with the switch %j, before reading the session', async (value) => {
    vi.stubEnv('MESSAGE_SOUND_ENABLED', value);
    expect((await put(sound)).status).toBe(404);
    expect(h.account).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves as the signed-in member', async () => {
    const res = await put(sound);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ message_sound: sound });
    expect(h.save).toHaveBeenCalledWith({ accountId: 'a', userId: 'u', role: 'viewer' }, sound);
  });

  it.each([null, { enabled: true }, { ...sound, volume: 101 }, { ...sound, user_id: 'other' }])('refuses %j', async (body) => {
    expect((await put(body)).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('needs a session, and limits how often a member can save', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put(sound)).status).toBe(429);
    h.account.mockRejectedValue({ status: 401 });
    expect((await put(sound)).status).toBe(401);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('sits behind the proxy’s CSRF check for cookie sessions', async () => {
    h.resolve.mockResolvedValue({ userId: 'u' });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(new NextRequest('https://crm.test/api/notifications/sound', {
      method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}',
    }));
    expect(response.status).toBe(403);
  });
});
