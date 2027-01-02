// Backlog 297: who may upload a font, and what is stored. The bytes themselves are judged in shop-font-file.test.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', ID = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';
const h = vi.hoisted(() => ({ role: 'admin', limited: false, put: vi.fn(), feature: vi.fn(), stored: false }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async () => {
    if (h.role !== 'admin') { const { ForbiddenError } = await import('@/lib/auth/errors'); throw new ForbiddenError(); }
    return { accountId: ACCOUNT, userId: USER, role: h.role };
  },
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: !h.limited }), rateLimitResponse: () => Response.json({}, { status: 429 }),
}));
vi.mock('@/lib/billing/entitlements', async (original) => ({ ...(await original<object>()), requireFeature: h.feature }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, run: (tx: unknown) => unknown) => run({ $queryRaw: async () => (h.stored ? [{ id: ID }] : []) }) }));
vi.mock('@/lib/storage/server', () => ({ putMedia: h.put }));

import { POST } from './route';

const font = new Uint8Array(readFileSync('src/app/fonts/shop/inter/inter-latin-400-normal.woff2'));
const post = (body: BodyInit, type = 'application/octet-stream') => POST(new Request('http://localhost/api/commerce/store-site/font', { method: 'POST', body, headers: { 'Content-Type': type } }));

beforeEach(() => {
  vi.stubEnv('PAGE_DESIGN_ENABLED', 'true');
  h.role = 'admin'; h.limited = false; h.stored = false;
  h.feature.mockReset().mockResolvedValue(undefined);
  h.put.mockReset().mockImplementation(async () => { h.stored = true; });
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/commerce/store-site/font', () => {
  it('stores a font in the workspace\'s own folder and with our own type', async () => {
    const res = await post(font, 'text/html');
    expect(res.status).toBe(200);
    const path = h.put.mock.calls[0][2] as string;
    expect(path).toMatch(new RegExp(`^account-${ACCOUNT}/shop-fonts/[0-9a-f]{64}\\.woff2$`));
    expect(h.put.mock.calls[0].slice(0, 2)).toEqual([expect.objectContaining({ accountId: ACCOUNT, userId: USER }), 'chat-media']);
    expect(h.put.mock.calls[0][4]).toBe('font/woff2');
    expect(await res.json()).toEqual({ font: { id: ID, url: expect.stringContaining('/api/media/object?') } });
  });

  it('stores the same font again under the same name, so an upload repairs one whose file is missing', async () => {
    h.stored = true;
    const res = await post(font);
    expect([res.status, (await res.json()).font.id]).toEqual([200, ID]);
    await post(font);
    expect(h.put).toHaveBeenCalledTimes(2);
    expect(h.put.mock.calls[1]).toEqual(h.put.mock.calls[0]);
    expect(h.put.mock.calls[0][5], 'upsert').toBe(true);
  });

  it('refuses anything that is not a font, and one over 1 MB, and stores nothing', async () => {
    for (const body of ['<script>alert(1)</script>', '<svg onload="alert(1)"/>', 'wOF2'.padEnd(100, 'x'), '']) {
      const res = await post(body, 'font/woff2');
      expect([res.status, (await res.json()).field], body).toEqual([400, 'font']);
    }
    const res = await post(new Uint8Array(1024 * 1024 + 1), 'font/woff2');
    expect([res.status, (await res.json()).field]).toEqual([400, 'font_size']);
    expect(h.put).not.toHaveBeenCalled();
  });

  it('is 404 while the switch is off, and refuses an agent, a limited admin and a plan without the shop', async () => {
    vi.stubEnv('PAGE_DESIGN_ENABLED', '1');
    expect((await post(font)).status).toBe(404);
    vi.stubEnv('PAGE_DESIGN_ENABLED', 'true');
    h.role = 'agent';
    expect((await post(font)).status).toBe(403);
    h.role = 'admin'; h.limited = true;
    expect((await post(font)).status).toBe(429);
    h.limited = false;
    const { PlanLimitError } = await import('@/lib/billing/entitlements');
    h.feature.mockRejectedValue(new PlanLimitError('no shop', { feature: 'storefront' } as never));
    expect((await post(font)).status).toBe(402);
    expect(h.put).not.toHaveBeenCalled();
  });
});
