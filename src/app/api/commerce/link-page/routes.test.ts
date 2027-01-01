// v2.4-e2 and fix-h (the page itself): who may read and save the link page grid and read its clicks, the switch, the write limit and the 400s.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'agent', limited: false, get: vi.fn(), save: vi.fn(), stats: vi.fn(), savePage: vi.fn() }));

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async (minimum: string) => {
    const order = ['viewer', 'agent', 'admin', 'owner'];
    if (order.indexOf(h.role) < order.indexOf(minimum)) { const { ForbiddenError } = await import('@/lib/auth/errors'); throw new ForbiddenError('Insufficient workspace role'); }
    return { userId: 'u', accountId: 'a', role: h.role };
  },
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => (h.limited ? { success: false, limit: 1, remaining: 0, reset: Date.now() + 60_000 } : { success: true, limit: 1, remaining: 1, reset: 0 }),
}));
vi.mock('@/lib/commerce/link-page-grid', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/link-page-grid')>()), getLinkPageGrid: h.get, saveLinkPageGrid: h.save,
}));
vi.mock('@/lib/commerce/link-page-analytics', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/link-page-analytics')>()), getLinkPageStats: h.stats,
}));

vi.mock('@/lib/commerce/link-page', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/link-page')>()), saveLinkPage: h.savePage,
}));

import { PUT as putPage } from './route';
import { GET as getGrid, PUT as putGrid } from './grid/route';
import { GET as getStats } from './stats/route';

const put = (body: unknown) => putGrid(new Request('https://app.test/api/commerce/link-page/grid', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}));
const stats = (days?: string) => getStats(new Request(`https://app.test/api/commerce/link-page/stats${days === undefined ? '' : `?days=${days}`}`));

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
  h.role = 'agent'; h.limited = false;
  h.get.mockReset().mockResolvedValue({ enabled: false });
  h.save.mockReset().mockResolvedValue({ enabled: true });
  h.savePage.mockReset().mockResolvedValue({ enabled: true });
  h.stats.mockReset().mockResolvedValue({ total: 0, days: [], targets: [] });
});

describe('PUT /api/commerce/link-page (fix-h)', () => {
  const body = { enabled: true, bio: null, links: [], featured_product_ids: [] };
  const save = (extra: Record<string, unknown> = {}) => putPage(new Request('https://app.test/api/commerce/link-page', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, ...extra }),
  }));
  const saved = { enabled: true, bio: null, links: [], featuredProductIds: [] };

  it('takes the address only while the switch is on', async () => {
    h.role = 'admin';
    expect((await save({ handle: ' Veda ' })).status).toBe(200);
    expect(h.savePage).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: 'a' }), { ...saved, handle: 'veda' });
    const bad = await save({ handle: 'admin' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: 'invalid_handle', field: 'handle' });
    vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
    expect((await save({ handle: 'admin' })).status).toBe(200);
    expect(h.savePage).toHaveBeenLastCalledWith(expect.anything(), saved);
  });

  it('answers a taken address with 409', async () => {
    h.role = 'admin';
    const { StoreError } = await import('@/lib/commerce/store-settings');
    h.savePage.mockRejectedValue(new StoreError('handle_taken', { field: 'handle' }));
    const res = await save({ handle: 'veda' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'handle_taken' });
  });

  it('answers a refused title, description or picture with 400 and its field (backlog 307)', async () => {
    h.role = 'admin';
    for (const [field, bad] of [['seo_title', 'x'.repeat(71)], ['seo_description', 'a\u0000b'], ['image', 'http://x.test/a.png']] as const) {
      const res = await save({ [field]: bad });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid', field });
    }
    expect(h.savePage).not.toHaveBeenCalled();
    expect((await save({ seo_title: 'Tea', image: null })).status).toBe(200);
    expect(h.savePage).toHaveBeenLastCalledWith(expect.anything(), { ...saved, listing: { seo_title: 'Tea', image: null } });
  });

  it('reads the design only while its switch is on (backlog 297)', async () => {
    h.role = 'admin';
    const design = { buttons: 'soft', video: null, phones: false };
    expect((await save({ design })).status).toBe(200);
    expect(h.savePage.mock.lastCall![1]).not.toHaveProperty('design');
    vi.stubEnv('PAGE_DESIGN_ENABLED', 'true');
    expect((await save({ design })).status).toBe(200);
    expect(h.savePage.mock.lastCall![1]).toMatchObject({ design });
  });

  it('reads the gallery only while its switch is on (backlog 302)', async () => {
    h.role = 'admin';
    const gallery = [{ id: '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f', alt: 'Tea' }];
    for (const value of [undefined, '', 'TRUE', '1']) {
      vi.stubEnv('LINK_PAGE_GALLERY_ENABLED', value);
      expect((await save({ gallery })).status).toBe(200);
      expect(h.savePage).toHaveBeenLastCalledWith(expect.anything(), saved);
    }
    vi.stubEnv('LINK_PAGE_GALLERY_ENABLED', 'true');
    expect((await save({ gallery })).status).toBe(200);
    expect(h.savePage).toHaveBeenLastCalledWith(expect.anything(), { ...saved, gallery });
    const bad = await save({ gallery: [{ id: 'x' }] });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: 'invalid', field: 'gallery.0.id' });
    h.role = 'agent';
    expect((await save({ gallery })).status).toBe(403);
  });

  it('refuses an agent and holds the write limit', async () => {
    expect((await save({ handle: 'veda' })).status).toBe(403);
    h.role = 'admin'; h.limited = true;
    expect((await save({ handle: 'veda' })).status).toBe(429);
    expect(h.savePage).not.toHaveBeenCalled();
  });
});

describe('/api/commerce/link-page/grid', () => {
  it('lets an agent read and refuses an agent save', async () => {
    expect((await getGrid()).status).toBe(200);
    expect((await put({ enabled: true })).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves for an admin, within the write limit', async () => {
    h.role = 'admin';
    const res = await put({ enabled: true, instagram_account_id: null, targets: {} });
    expect(res.status).toBe(200);
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', userId: 'u' }), { enabled: true, instagramAccountId: null, targets: {} });
    h.limited = true;
    expect((await put({ enabled: true })).status).toBe(429);
  });

  it('names the bad target field', async () => {
    h.role = 'admin';
    const res = await put({ enabled: true, targets: { '123': 'https://evil.test' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid', field: 'targets.123' });
  });

  it('is 404 while the switch is off', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
    h.role = 'admin';
    expect((await getGrid()).status).toBe(404);
    expect((await put({ enabled: true })).status).toBe(404);
    expect(h.get).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe('/api/commerce/link-page/stats', () => {
  it('reads 7, 30 or 90 days for an agent (30 by default), and refuses other values', async () => {
    for (const days of ['7', '30', '90']) expect((await stats(days)).status).toBe(200);
    expect((await stats()).status).toBe(200);
    expect(h.stats.mock.calls.map((c) => c[1])).toEqual([7, 30, 90, 30]);
    for (const bad of ['15', '0', '-7', '7.0', 'x', '']) expect((await stats(bad)).status, bad).toBe(400);
  });

  it('refuses a viewer and is 404 while the switch is off', async () => {
    h.role = 'viewer';
    expect((await stats('7')).status).toBe(403);
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'no');
    h.role = 'agent';
    expect((await stats('7')).status).toBe(404);
  });
});
