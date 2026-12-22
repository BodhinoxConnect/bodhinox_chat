// GET /api/inbox/messages/[messageId]/product (v3.0-h): switch, roles, id check, result mapping and headers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), find: vi.fn() }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/commerce/product-inquiry', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/product-inquiry')>()),
  inquiryProductFor: h.find,
}));

import { GET } from './route';

const ID = '11111111-1111-4111-8111-111111111111';
const get = (messageId = ID) => GET(new Request('http://localhost/x'), { params: Promise.resolve({ messageId }) });
const product = { id: 'p1', name: 'Blue shirt', price_minor: 49950, currency: 'INR', image_url: null };

describe('product question route', () => {
  beforeEach(() => {
    vi.stubEnv('PRODUCT_INQUIRY_ENABLED', 'true');
    h.requireRole.mockReset().mockResolvedValue({ accountId: 'acct', userId: 'u-1', role: 'viewer' });
    h.find.mockReset().mockResolvedValue({ product });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('answers 404 with the switch off before any other work', async () => {
    vi.stubEnv('PRODUCT_INQUIRY_ENABLED', '');
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(h.requireRole).not.toHaveBeenCalled();
    expect(h.find).not.toHaveBeenCalled();
  });

  it('gives any member the product, uncached', async () => {
    const res = await get();
    expect(h.requireRole).toHaveBeenCalledWith('viewer');
    expect(h.find).toHaveBeenCalledWith({ accountId: 'acct', userId: 'u-1', role: 'viewer' }, ID);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ product });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('says only that an unknown product is unknown', async () => {
    h.find.mockResolvedValue({ product: null });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ product: null });
  });

  it('maps a bad id, a message it may not see and a refused caller', async () => {
    expect((await get('nope')).status).toBe(400);
    expect(h.find).not.toHaveBeenCalled();
    h.find.mockResolvedValue('not_found');
    const missing = await get();
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Cache-Control')).toBe('private, no-store');
    h.requireRole.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }));
    expect((await get()).status).toBe(401);
  });
});
