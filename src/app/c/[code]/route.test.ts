// The public tracked link: the switch, the one kind of 404, the redirect to wa.me or the link's own web address only, and what never reaches the log.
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

import { UNCOUNTED_HEADER } from '@/lib/chat-links/config';
import { GET } from './route';

const CODE = 'ABC2345';
/** resolve_chat_link: every code of the query that does not start with Z is a link. */
const found = async (_sql: TemplateStringsArray, codes: string[]) =>
  codes.filter((code) => !code.startsWith('Z')).map((code) => ({ code, link_id: 'l1', account_id: 'a1' }));
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari';
const get = (code = CODE, init: RequestInit = {}) => GET(
  new Request(`https://crm.test/c/${code}?to=https://evil.test&phone=15550001111`, { headers: { 'user-agent': UA, referer: 'https://shop.test/menu?email=a@b.c' }, ...init }),
  { params: Promise.resolve({ code }) });

beforeEach(() => {
  vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
  h.resolve.mockImplementation(found);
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
    h.resolve.mockImplementation(found);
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

  it('records the page our website button names, with the site from the browser, and no other parameter', async () => {
    const click = (query: string, referer?: string) => GET(new Request(`https://crm.test/c/${CODE}?${query}`, { headers: { 'user-agent': UA, ...(referer ? { referer } : {}) } }),
      { params: Promise.resolve({ code: CODE }) });
    await click('p=%2Fshop%2Fshoes%3Femail%3Da%40b.c&utm_source=ad', 'https://shop.test/');
    await click('p=%2Fshop');
    await click('p=%2F%2Fevil.test', 'https://shop.test/menu');
    expect(h.inserts.map((row) => row.slice(2, 4))).toEqual([['shop.test', '/shop/shoes'], [null, '/shop'], ['shop.test', '/menu']]);
    expect(JSON.stringify(h.inserts)).not.toMatch(/a@b|utm|ad"/);
  });

  it('redirects without counting for HEAD and over the limit', async () => {
    expect((await get(CODE, { method: 'HEAD' })).status).toBe(302);
    expect(h.limit).not.toHaveBeenCalled();
    h.limit.mockResolvedValue({ success: false, limit: 1, remaining: 0, reset: 0 });
    expect((await get()).status).toBe(302);
    expect(h.inserts).toEqual([]);
  });

  it.each([['sec-purpose', 'prefetch;prerender'], ['purpose', 'Prefetch'], ['user-agent', 'WhatsApp/2.24.1 A']])('opens for a prefetch or a robot (%s: %s) without counting it', async (name, value) => {
    expect((await get(CODE, { headers: { 'user-agent': UA, [name]: value } })).status).toBe(302);
    expect(h.limit).not.toHaveBeenCalled();
    expect(h.inserts).toEqual([]);
    expect((await get(CODE, { headers: { 'user-agent': UA, 'sec-purpose': 'navigate' } })).status).toBe(302);
    expect(h.inserts).toHaveLength(1);
  });

  it('a visitor over the address limit still reaches WhatsApp, uncounted, with one lookup per code', async () => {
    const over = (code: string) => get(code, { headers: { 'user-agent': UA, [UNCOUNTED_HEADER]: '1' } });
    const answers = await Promise.all(Array.from({ length: 50 }, () => over('DDD2345')));
    expect(new Set(answers.map((res) => res.status))).toEqual(new Set([302]));
    expect(answers[0].headers.get('location')).toContain('https://wa.me/919876543210');
    expect((await over('ZZZ2345')).status).toBe(404);
    expect((await over('ZZZ2345')).status).toBe(404);
    expect(h.resolve).toHaveBeenCalledTimes(2);
    expect(h.limit).not.toHaveBeenCalled();
    expect(h.inserts).toEqual([]);
  });

  it('a flood of different codes over the limit runs one lookup at a time, and a real link still opens', async () => {
    let now = 0, most = 0;
    h.resolve.mockImplementation(async (sql: TemplateStringsArray, codes: string[]) => {
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 5));
      now--;
      return found(sql, codes);
    });
    const letters = 'ABCDEFGHJK';
    const codes = Array.from({ length: 100 }, (_, i) => `ZZZZZ${letters[Math.floor(i / 10)]}${letters[i % 10]}`);
    const answers = await Promise.all([...codes, 'EEE2345'].map((code) => get(code, { headers: { [UNCOUNTED_HEADER]: '1' } })));
    expect(answers.map((res) => res.status)).toEqual([...Array(100).fill(404), 302]);
    expect(most).toBe(1);
    expect(h.resolve.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('once a link is over its own limit, asks neither the counter nor the database again for each click', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 1, remaining: 0, reset: Date.now() + 60_000 });
    for (let i = 0; i < 10; i++) expect((await get('FFF2345')).status).toBe(302);
    expect(h.limit).toHaveBeenCalledTimes(1);
    expect(h.resolve).toHaveBeenCalledTimes(2);
    expect(h.inserts).toEqual([]);
  });

  it('does not remember a failed lookup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const over = () => get('GGG2345', { headers: { [UNCOUNTED_HEADER]: '1' } });
    h.resolve.mockRejectedValueOnce(new Error('down'));
    expect((await over()).status).toBe(503);
    expect((await over()).status).toBe(302);
  });

  describe('a link that opens a web address (backlog 299)', () => {
    const web = (web_url: string) => { h.rows = [{ code: CODE, prefill: '', phone: null, web_url }]; };
    beforeEach(() => {
      vi.stubEnv('QR_WEB_LINKS_ENABLED', 'true');
      web('https://example.com/menu?table=4');
    });

    it('opens the stored address and counts the click like any other, whatever the request asks for', async () => {
      const res = await get('abc2345');
      expect([res.status, res.headers.get('location')]).toEqual([302, 'https://example.com/menu?table=4']);
      expect([res.headers.get('cache-control'), res.headers.get('referrer-policy'), res.headers.get('x-robots-tag')]).toEqual(['no-store', 'no-referrer', 'noindex, nofollow']);
      expect(h.inserts).toEqual([['a1', 'l1', 'shop.test', '/menu', 'mobile']]);
    });

    it('is the usual 404, without a click, while either switch is off', async () => {
      for (const name of ['QR_WEB_LINKS_ENABLED', 'CHAT_SOURCE_TRACKING_ENABLED']) {
        vi.stubEnv(name, '');
        const res = await get();
        expect([res.status, await res.text(), res.headers.get('location')]).toEqual([404, 'Link not found', null]);
        vi.stubEnv(name, 'true');
      }
      expect(h.inserts).toEqual([]);
    });

    it.each(['http://example.com/', 'javascript:alert(1)', 'https://127.0.0.1/', 'https://user:pass@example.com/', 'https://crm.test/c/ABC2345', '//evil.test'])('checks the stored address again: %s does not open', async (address) => {
      vi.stubEnv('APP_URL', 'https://crm.test');
      web(address);
      expect((await get()).status).toBe(404);
      expect(h.inserts).toEqual([]);
    });

    it('over a limit a changed address works within 5 seconds, while a WhatsApp link is kept for 30', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const over = async (code: string) => (await get(code, { headers: { 'user-agent': UA, [UNCOUNTED_HEADER]: '1' } })).headers.get('location');
        expect(await over('HHH2345')).toBe('https://example.com/menu?table=4');
        web('https://example.com/new');
        vi.setSystemTime(Date.now() + 4_900);
        expect(await over('HHH2345')).toBe('https://example.com/menu?table=4');
        vi.setSystemTime(Date.now() + 200);
        expect(await over('HHH2345')).toBe('https://example.com/new');
        h.rows = [{ code: 'JJJ2345', prefill: '', phone: '919876543210', web_url: null }];
        expect(await over('JJJ2345')).toContain('https://wa.me/919876543210');
        h.rows = [];
        vi.setSystemTime(Date.now() + 29_000);
        expect(await over('JJJ2345')).toContain('https://wa.me/919876543210');
        expect(h.inserts).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('answers 503 on a failure and logs no code, page or visitor', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.resolve.mockRejectedValue(new Error(`boom ${CODE} https://shop.test/menu ${UA}`));
    expect((await get()).status).toBe(503);
    expect(log.mock.calls).toEqual([['[chat-link] redirect failed', { category: 'Error' }]]);
  });
});
