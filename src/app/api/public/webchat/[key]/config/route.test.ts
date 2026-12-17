import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calledAny, expectNoLeak, GATE, KEY, mocks, params, resetMocks } from '../../_lib/route-mocks';

vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a), limitConfig: (...a: unknown[]) => mocks.limitConfig(...a) }));

import { GET } from './route';

const get = (origin?: string, key = KEY) =>
  GET(new Request(`https://app.test/api/public/webchat/${key}/config`, { headers: origin ? { origin } : {} }), params(key));

beforeEach(() => {
  resetMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] GET /api/public/webchat/[key]/config', () => {
  it('answers 404 before any lookup or limit while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    const response = await get('https://shop.example.com');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'not_found' });
    expect(calledAny()).toBe(false);
  });

  it('answers 404 for a malformed or unknown key', async () => {
    expect((await get(undefined, 'wk_bad')).status).toBe(404);
    expect(mocks.widgetGate).not.toHaveBeenCalled();
    mocks.widgetGate.mockResolvedValue(null);
    expect((await get()).status).toBe(404);
  });

  it('returns exactly the fixed fields, cacheable, with CORS only for an allowed origin', async () => {
    const allowed = await get('https://shop.example.com');
    expect(allowed.status).toBe(200);
    await expectNoLeak(allowed);
    expect(await allowed.json()).toEqual({ key: KEY, max_message_length: 4000, poll: { open_ms: 3000, closed_ms: 20000 },
      uploads: { enabled: false, max_bytes: 5242880, types: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'] },
      away: false, labels: { open: 'Open chat', close: 'Close chat', unread: 'Open chat, {count} unread', title: 'Chat with us', dismiss: 'Dismiss message' },
      launcher: { color: null, on_color: null, icon: 'chat', image: null },
      display: { pages: { mode: 'all', patterns: [] }, devices: 'all', side: 'right', x: 20, y: 20, launcher: 'show',
        auto: { seconds: null, scroll: null }, teaser: null, off_hours: false } });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect(allowed.headers.get('vary')).toBe('Origin, Accept-Language');
    expect(allowed.headers.get('cache-control')).toBe('public, max-age=60');
    const other = await get('https://evil.test');
    expect(other.status).toBe(200);
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    mocks.widgetGate.mockResolvedValue({ ...GATE, allowedDomains: [] });
    expect((await get('https://shop.example.com')).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('[v1.2-w4] passes the gate\'s away flag through', async () => {
    mocks.widgetGate.mockResolvedValue({ ...GATE, away: true });
    expect((await (await get('https://shop.example.com')).json()).away).toBe(true);
  });

  it('[v1.2-w6] answers the labels in the visitor\'s language', async () => {
    const response = await GET(new Request(`https://app.test/api/public/webchat/${KEY}/config`, { headers: { 'accept-language': 'pt-BR,pt;q=0.9' } }), params());
    expect((await response.json()).labels.close).toBe('Fechar chat');
  });

  it('answers 429 with Retry-After and a code-only body', async () => {
    mocks.limitConfig.mockReturnValue({ success: false, remaining: 0, reset: Date.now() + 30_000, limit: 120 });
    const response = await get();
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await response.json()).toEqual({ code: 'too_many' });
  });
});
