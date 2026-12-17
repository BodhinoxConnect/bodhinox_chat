import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reports: [] as unknown[], dbUsed: 0 }));
vi.mock('@/lib/db/prisma', () => {
  const trap = () => { h.dbUsed += 1; throw new Error('no database here'); };
  return { getPrisma: trap, getAuthPrisma: trap, getWorkerPrisma: trap, getPlatformPrisma: trap, getMigrationPrisma: trap, platformDatabaseConfigured: () => false };
});
vi.mock('@/lib/ops/error-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ops/error-report')>();
  return { ...actual, reportClientReport: vi.fn((report: unknown) => { h.reports.push(report); }) };
});

import { POST } from './route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const ORIGIN = 'https://app.example.com';
const valid = { v: 1, boundary: 'page', name: 'TypeError', digest: '1234567890', build: 'abc1234', route: '/contacts/:id',
  frames: [{ f: '/_next/static/chunks/app/page-abc.js', l: 1, c: 20, fn: 'renderRow' }] };
let ipCounter = 0;
const post = (body: unknown, headers: Record<string, string> = {}, ip = `203.0.113.${(ipCounter += 1) % 250}`) =>
  POST(new Request(`${ORIGIN}/api/ops/client-error`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.1, ${ip}`, ...headers } }));

beforeEach(() => {
  h.reports = []; h.dbUsed = 0;
  vi.stubEnv('APP_URL', ORIGIN);
  vi.stubEnv('ERROR_TRACKING_ENABLED', 'true');
  vi.stubEnv('ERROR_TRACKING_DSN', 'https://key@errors.example.com/1');
  __resetRateLimitForTests();
});
afterEach(() => { vi.unstubAllEnvs(); expect(h.dbUsed).toBe(0); });

describe('[v1.1-b] POST /api/ops/client-error', () => {
  it('answers 404 and forwards nothing when the switch is off', async () => {
    vi.stubEnv('ERROR_TRACKING_ENABLED', '');
    const response = await post(valid);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'not_found' });
    vi.stubEnv('ERROR_TRACKING_ENABLED', 'true');
    vi.stubEnv('ERROR_TRACKING_DSN', '');
    expect((await post(valid)).status).toBe(404);
    expect(h.reports).toEqual([]);
  });

  it('accepts a report from a shop’s own address, from that address only (v1.4-f)', async () => {
    const shop = { 'x-shop-domain': 'shop.brand.com', origin: 'http://shop.brand.com' };
    expect((await post(valid, shop)).status).toBe(403);
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
    expect((await post(valid, shop)).status).toBe(204);
    expect((await post(valid, { ...shop, origin: ORIGIN })).status).toBe(403);
    expect((await post(valid)).status).toBe(204);
  });

  it('refuses a wrong or missing Origin and a cross-site fetch', async () => {
    expect((await post(valid, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await POST(new Request(`${ORIGIN}/api/ops/client-error`, { method: 'POST', body: JSON.stringify(valid) }))).status).toBe(403);
    expect((await post(valid, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(h.reports).toEqual([]);
  });

  it('refuses a body over 4096 bytes, by content-length and by stream', async () => {
    const big = { ...valid, route: '/x'.repeat(3000) };
    expect((await post(big)).status).toBe(413);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(5000))); controller.close(); } });
    const request = new Request(`${ORIGIN}/api/ops/client-error`, { method: 'POST', body: stream, duplex: 'half',
      headers: { origin: ORIGIN, 'x-forwarded-for': '203.0.113.251' } } as RequestInit);
    expect((await POST(request)).status).toBe(413);
  });

  it('limits one IP to 10 a minute and everyone to 300 a minute', async () => {
    for (let i = 0; i < 10; i += 1) expect((await post(valid, {}, '192.0.2.7')).status).toBe(204);
    expect((await post(valid, {}, '192.0.2.7')).status).toBe(429);
    __resetRateLimitForTests();
    let last = 0;
    for (let i = 0; i < 301; i += 1) last = (await post(valid, {}, `10.0.${Math.floor(i / 9)}.${i % 9}`)).status;
    expect(last).toBe(429);
  });

  it('rejects extra keys, a message, foreign frames and odd names; templates a raw route', async () => {
    for (const body of [{ ...valid, extra: 1 }, { ...valid, message: 'Customer Priya' }, { ...valid, name: 'Type Error' },
      { ...valid, frames: [{ f: 'https://cdn.example.net/x.js', l: 1, c: 1 }] }, { ...valid, frames: [{ f: '/_next/static/a.js', l: 1, c: 1, url: 'x' }] },
      { ...valid, v: 2 }, { ...valid, boundary: 'other' }, { ...valid, digest: 'has space' }, 'not json']) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'invalid' });
    }
    expect(h.reports).toEqual([]);
    expect((await post({ ...valid, route: '/my-booking/S3cr3tT0k3n?x=1' })).status).toBe(204);
    expect(JSON.stringify(h.reports)).not.toContain('S3cr3t');
    expect((h.reports[0] as { tags: { route: string } }).tags.route).toBe('/my-booking/:id');
  });

  it('a valid report answers 204 with no body and forwards exactly one report without free text', async () => {
    const response = await post(valid);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(h.reports).toEqual([{ name: 'TypeError', message: '[redacted]', level: 'error',
      frames: [{ file: '/_next/static/chunks/app/page-abc.js', line: 1, col: 20, inApp: true, fn: 'renderRow' }],
      tags: { source: 'client', boundary: 'page', route: '/contacts/:id', build: 'abc1234', digest: '1234567890' } }]);
  });
});
