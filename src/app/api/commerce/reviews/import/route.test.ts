import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', FILE = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', limited: false, csrfOk: true, importReviews: vi.fn(), listReviewImports: vi.fn(), publishReviewImport: vi.fn(), revalidateShop: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }),
  assertMutation: async () => { if (!h.csrfOk) { const { ForbiddenError } = await import('@/lib/auth/errors'); throw new ForbiddenError('csrf'); } },
}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: async () => {} }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: !h.limited }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/commerce/shop-cache', () => ({ revalidateShop: h.revalidateShop }));
vi.mock('@/lib/commerce/review-import', () => ({ importReviews: h.importReviews, listReviewImports: h.listReviewImports, publishReviewImport: h.publishReviewImport }));

import { GET, POST } from './route';
import { POST as PUBLISH } from './[id]/publish/route';

const upload = (body = 'sku,stars,date\nA,5,2026-01-01') => POST(new Request('http://localhost/x', { method: 'POST', body }));
const list = () => GET(new Request('http://localhost/x'));
const publish = () => PUBLISH(new Request('http://localhost/x', { method: 'POST' }), { params: Promise.resolve({ id: FILE }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('REVIEW_TOOLS_ENABLED', 'true');
  Object.assign(h, { role: 'admin', limited: false, csrfOk: true });
  h.importReviews.mockResolvedValue({ import_id: FILE, added: 1, duplicates: 0, skipped: 0, errors: [] });
  h.listReviewImports.mockResolvedValue([{ id: FILE, imported_at: '2026-12-26T00:00:00.000Z', pending: 1 }]);
  h.publishReviewImport.mockResolvedValue(1);
});
afterEach(() => vi.unstubAllEnvs());

describe('review file routes (335)', () => {
  it('import, list and publish for an admin of the session\'s workspace', async () => {
    expect(await (await upload()).json()).toEqual({ result: expect.objectContaining({ import_id: FILE, added: 1 }) });
    expect(h.importReviews).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER, role: 'admin' }), 'sku,stars,date\nA,5,2026-01-01');
    expect(h.revalidateShop).not.toHaveBeenCalled(); // nothing public changed yet
    expect(await (await list()).json()).toMatchObject({ available: true, files: [{ id: FILE, pending: 1 }] });
    expect(await (await publish()).json()).toEqual({ published: 1 });
    expect(h.revalidateShop).toHaveBeenCalledWith(ACCOUNT);
  });

  it('refuse agents, a missing CSRF token, too many calls and more than 1 MB', async () => {
    h.role = 'agent';
    expect([(await upload()).status, (await list()).status, (await publish()).status]).toEqual([403, 403, 403]);
    Object.assign(h, { role: 'admin', csrfOk: false });
    expect([(await upload()).status, (await publish()).status]).toEqual([403, 403]);
    Object.assign(h, { csrfOk: true, limited: true });
    expect([(await upload()).status, (await publish()).status]).toEqual([429, 429]);
    h.limited = false;
    const big = await upload('x'.repeat(1024 * 1024 + 1));
    expect([big.status, (await big.json()).code]).toEqual([413, 'csv_too_large']);
    expect(h.importReviews).not.toHaveBeenCalled();
    expect(h.publishReviewImport).not.toHaveBeenCalled();
  });

  it('are not there with the switch off', async () => {
    vi.stubEnv('REVIEW_TOOLS_ENABLED', '');
    expect([(await upload()).status, (await publish()).status]).toEqual([404, 404]);
    expect(await (await list()).json()).toEqual({ available: false });
    expect([h.importReviews, h.listReviewImports, h.publishReviewImport].every((f) => f.mock.calls.length === 0)).toBe(true);
  });
});
