import { NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', requireSession: vi.fn(), assertMutation: vi.fn(), get: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), limited: false }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.requireSession, assertMutation: h.assertMutation }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: !h.limited }), rateLimitResponse: () => NextResponse.json({}, { status: 429 }), RATE_LIMITS: { adminAction: {} },
}));
vi.mock('@/lib/integrations/indiamart/connection', async (original) => ({
  ...(await original<typeof import('@/lib/integrations/indiamart/connection')>()),
  getIndiamartSettings: h.get, connectIndiamart: h.connect, disconnectIndiamart: h.disconnect,
}));
import { ForbiddenError } from '@/lib/auth/errors';
import { IndiamartRequestError } from '@/lib/integrations/indiamart/connection';
import { DELETE, GET, POST } from './route';

const URL = 'https://app.example.test/api/integrations/indiamart';
const post = (body: string) => POST(new Request(URL, { method: 'POST', body }));
const del = () => DELETE(new Request(URL, { method: 'DELETE' }));

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'admin'; h.limited = false;
  h.requireSession.mockImplementation(async () => ({ accountId: 'a', userId: 'u', sessionId: 's', role: h.role }));
  h.assertMutation.mockResolvedValue(undefined);
  h.get.mockResolvedValue({ connection: null });
  vi.stubEnv('INDIAMART_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/integrations/indiamart', () => {
  it('answers 404 before looking at the session while the switch is off; disconnect still works', async () => {
    vi.stubEnv('INDIAMART_ENABLED', '');
    expect((await GET(new Request(URL))).status).toBe(404);
    expect((await post('{}')).status).toBe(404);
    expect(h.requireSession).not.toHaveBeenCalled();
    expect((await del()).status).toBe(200);
    expect(h.disconnect).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', userId: 'u' }));
  });
  it('is for admins', async () => {
    h.role = 'agent';
    for (const response of [await GET(new Request(URL)), await post('{"apiKey":"x"}'), await del()]) expect(response.status).toBe(403);
    expect(h.get).not.toHaveBeenCalled();
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.disconnect).not.toHaveBeenCalled();
  });
  it('needs the Origin and CSRF proof, and is rate limited', async () => {
    h.assertMutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await post('{"apiKey":"x"}')).status).toBe(403);
    expect((await del()).status).toBe(403);
    h.assertMutation.mockResolvedValue(undefined);
    h.limited = true;
    expect((await post('{"apiKey":"x"}')).status).toBe(429);
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.disconnect).not.toHaveBeenCalled();
  });
  it('refuses a body that is too long or not JSON', async () => {
    for (const body of [JSON.stringify({ apiKey: 'x'.repeat(5000) }), '{nope']) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'invalid_request' });
    }
    expect(h.connect).not.toHaveBeenCalled();
  });
  it('connects, and answers a refusal with its code only', async () => {
    const response = await post('{"apiKey":"k"}');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a' }), { apiKey: 'k' });
    h.connect.mockRejectedValue(new IndiamartRequestError('key_in_use'));
    const refused = await post('{"apiKey":"k"}');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ code: 'key_in_use' });
  });
});
