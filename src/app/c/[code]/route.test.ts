// The public tracked link: the switch, the one kind of 404, the wa.me-only redirect, and what never reaches the log.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolve: vi.fn(), limit: vi.fn(), rows: [] as unknown[], inserts: [] as unknown[][] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.resolve }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async () => h.rows,
    $executeRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => { h.inserts.push(values); return 1; },
  }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { GET } from './route';

const CODE = 'ABC2345';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari';
const get = (code = CODE, init: RequestInit = {}) => GET(
  new Request(`https://crm.test/c/${code}?to=https://evil.test&phone=15550001111`, { headers: { 'user-agent': UA, referer: 'https://shop.test/menu?email=a@b.c' }, ...init }),
  { params: Promise.resolve({ code }) });

beforeEach(() => {
  vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
  h.resolve.mockResolvedValue([{ link_id: 'l1', account_id: 'a1' }]);
  h.limit.mockResolvedValue({ success: true, limit: 1, remaining: 1, reset: 0 });
  h.rows = [{ code: CODE, prefill: 'Hi & hello', phone: '+91 98765 43210' }];
  h.inserts = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('GET /c/<code>', () => {
  it('is 404 without touching the database while the switch is off or for a malformed code', async () => {
    for (const bad of ['ABC234', 'ABC23456', 'ABO2345', '..%2Fx', '//evil.test']) expect((await get(bad)).status, bad).toBe(404);
    for (const off of ['', '1', 'TRUE']) {
      vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', off);
      expect((await get()).status).toBe(404);
    }
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('gives the same 404 for an unknown code and a link whose number is gone', async () => {
    h.rows = [];
    const gone = await get();
    h.resolve.mockResolvedValue([]);
    const unknown = await get();
    expect([gone.status, unknown.status]).toEqual([404, 404]);
    expect(await gone.text()).toBe(await unknown.text());
    h.resolve.mockResolvedValue([{ link_id: 'l1', account_id: 'a1' }]);
    h.rows = [{ code: CODE, prefill: '', phone: null }];
    expect((await get()).status).toBe(404);
    expect(h.inserts).toEqual([]);
  });

  it('opens WhatsApp with the link\'s own number and code, whatever the request asks for', async () => {
    const res = await get('abc2345');
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('location')!);
    expect(`${target.origin}${target.pathname}`).toBe('https://wa.me/919876543210');
    expect([...target.searchParams.keys()]).toEqual(['text']);
    expect(target.searchParams.get('text')).toBe(`Hi & hello (ref ${CODE})`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    // The page without its query, and a device class: nothing else about the visitor.
    expect(h.inserts).toEqual([['a1', 'l1', 'shop.test', '/menu', 'mobile']]);
  });

  it('redirects without counting for HEAD and over the limit', async () => {
    expect((await get(CODE, { method: 'HEAD' })).status).toBe(302);
    expect(h.limit).not.toHaveBeenCalled();
    h.limit.mockResolvedValue({ success: false, limit: 1, remaining: 0, reset: 0 });
    expect((await get()).status).toBe(302);
    expect(h.inserts).toEqual([]);
  });

  it('answers 503 on a failure and logs no code, page or visitor', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.resolve.mockRejectedValue(new Error(`boom ${CODE} https://shop.test/menu ${UA}`));
    expect((await get()).status).toBe(503);
    expect(log.mock.calls).toEqual([['[chat-link] redirect failed', { category: 'Error' }]]);
  });
});
