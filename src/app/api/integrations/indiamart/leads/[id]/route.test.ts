import { NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', assertMutation: vi.fn(), erase: vi.fn(), list: vi.fn(), limited: false }));
vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ accountId: 'a', userId: 'u', sessionId: 's', role: h.role }), assertMutation: h.assertMutation }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: !h.limited }), rateLimitResponse: () => NextResponse.json({}, { status: 429 }), RATE_LIMITS: { adminAction: {} },
}));
vi.mock('@/lib/integrations/indiamart/connection', async (original) => ({
  ...(await original<typeof import('@/lib/integrations/indiamart/connection')>()), eraseIndiamartLead: h.erase, listUnlinkedIndiamartLeads: h.list,
}));
import { ForbiddenError } from '@/lib/auth/errors';
import { GET } from '../route';
import { DELETE } from './route';

const URL = 'https://app.example.test/api/integrations/indiamart/leads';
const del = () => DELETE(new Request(`${URL}/lead`, { method: 'DELETE' }), { params: Promise.resolve({ id: 'lead' }) });
const get = () => GET(new Request(`${URL}?before=x`));

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'admin'; h.limited = false;
  h.assertMutation.mockResolvedValue(undefined);
  h.erase.mockResolvedValue(true);
  h.list.mockResolvedValue({ leads: [], next: null });
  vi.stubEnv('INDIAMART_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/integrations/indiamart/leads', () => {
  it('deletes one enquiry, also while the switch is off, and answers 404 when there is none', async () => {
    vi.stubEnv('INDIAMART_ENABLED', '');
    const response = await del();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(h.erase).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', userId: 'u' }), 'lead');
    h.erase.mockResolvedValue(false);
    expect((await del()).status).toBe(404);
    expect((await get()).status).toBe(404);
    expect(h.list).not.toHaveBeenCalled();
  });
  it('is for admins, needs the Origin and CSRF proof, and is rate limited', async () => {
    h.role = 'agent';
    expect([(await del()).status, (await get()).status]).toEqual([403, 403]);
    h.role = 'admin';
    h.assertMutation.mockRejectedValueOnce(new ForbiddenError('Invalid CSRF token'));
    expect((await del()).status).toBe(403);
    h.limited = true;
    expect((await del()).status).toBe(429);
    expect(h.erase).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect((await get()).status).toBe(200);
    expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a' }), 'x');
  });
});
