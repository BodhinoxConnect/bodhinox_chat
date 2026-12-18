import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError } from '@/lib/auth/errors';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ signedIn: true, open: vi.fn() }));

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async () => {
    if (!h.signedIn) throw new AuthError('Authentication required', 401);
    return { accountId: ACCOUNT, userId: USER, role: 'viewer', sessionId: 's' };
  },
}));
vi.mock('@/lib/inbox/open-by-phone', () => ({ openByPhonePath: h.open }));

import { POST } from './route';

const post = (body: unknown) => POST(new Request('http://localhost/api/inbox/open', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  h.signedIn = true;
  h.open.mockResolvedValue('/inbox?compose=919876543210');
});

describe('POST /api/inbox/open (v2.1-k)', () => {
  it('answers 401 without a session and looks nothing up', async () => {
    h.signedIn = false;
    expect((await post({ phone: '+919876543210' })).status).toBe(401);
    expect(h.open).not.toHaveBeenCalled();
  });
  it('answers only the path, privately and never cached', async () => {
    const response = await post({ phone: '+919876543210' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ path: '/inbox?compose=919876543210' });
    expect(h.open).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'viewer' }, '+919876543210');
  });
  it('passes a missing or odd body on as no number', async () => {
    h.open.mockResolvedValue('/inbox');
    const response = await POST(new Request('http://localhost/api/inbox/open', { method: 'POST', body: 'not json' }));
    expect(await response.json()).toEqual({ path: '/inbox' });
    expect(h.open).toHaveBeenCalledWith(expect.anything(), undefined);
  });
});
