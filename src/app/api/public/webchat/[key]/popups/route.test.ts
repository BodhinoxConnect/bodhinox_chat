// v2.2-f: GET popups and POST a pop-up's code (the real tenancy, limits and rows: src/lib/webchat/popups.integration.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectNoLeak, GATE, KEY, mocks, params, resetMocks } from '../../_lib/route-mocks';

const h = vi.hoisted(() => ({ list: vi.fn(), mint: vi.fn(), limitList: vi.fn(), limitIp: vi.fn(), limitWidget: vi.fn() }));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a), limitPopups: h.limitList, limitPopupCodeIp: h.limitIp,
  limitPopupCodeWidget: h.limitWidget }));
vi.mock('@/lib/webchat/popup-codes', () => ({ loadPublicPopups: h.list, mintPopupCode: h.mint, widgetHasPopups: vi.fn() }));

import { GET } from './route';
import { POST } from './[popupId]/code/route';

const SITE = 'https://shop.example.com';
const POPUP = '33333333-3333-4333-8333-333333333333';
const limited = { success: false, remaining: 0, reset: Date.now() + 30_000, limit: 1 };
const popup = { id: POPUP, position: 0, name: 'Internal name', kind: 'coupon', enabled: true, whatsapp_config_id: '44444444-4444-4444-8444-444444444444',
  content: { headline: '10% off', body: '', button_label: '', badge: '10% OFF', fine_print: '', collect_phone: false },
  rules: { pages: { mode: 'all', patterns: [] }, devices: 'all', after_seconds: 5, scroll_percent: null, repeat_days: 7 }, message_text: 'Hi', reply_text: 'SECRET10' };

const get = (headers: Record<string, string> = { origin: SITE }, key = KEY) =>
  GET(new Request(`https://app.test/api/public/webchat/${key}/popups`, { headers }), params(key));
const post = (body: string | undefined = '{}', headers: Record<string, string> = { origin: SITE }, id = POPUP, key = KEY) =>
  POST(new Request(`https://app.test/api/public/webchat/${key}/popups/${id}/code`, { method: 'POST', body, headers: { 'content-type': 'text/plain', ...headers } }),
    { params: Promise.resolve({ key, popupId: id }) });

beforeEach(() => {
  resetMocks();
  for (const fn of Object.values(h)) fn.mockReset();
  h.list.mockResolvedValue([popup]);
  h.limitList.mockReturnValue(null);
  h.limitIp.mockResolvedValue(null);
  h.limitWidget.mockResolvedValue(null);
  h.mint.mockImplementation(async (input: { limitWidget(): Promise<void> }) => { await input.limitWidget(); return 'https://wa.me/919800000000?text=Hi%20CODE%20ABCD2345'; });
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('WEBCHAT_POPUPS_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] switch off', () => {
  it.each(['WEBCHAT_ENABLED', 'WEBCHAT_POPUPS_ENABLED'])('both routes answer 404 before any lookup while %s is off', async (name) => {
    vi.stubEnv(name, '');
    for (const response of [await get(), await post()]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ code: 'not_found' });
    }
    expect(mocks.widgetGate).not.toHaveBeenCalled();
    expect(h.mint).not.toHaveBeenCalled();
  });
});

describe('[SEC-01] GET popups', () => {
  it('answers the pop-ups without the number, the name or the reply, cacheable, with CORS only for an allowed origin', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    const text = await expectNoLeak(response);
    for (const secret of ['Internal name', 'SECRET10', popup.whatsapp_config_id]) expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toEqual({
      popups: [{ id: POPUP, kind: 'coupon', headline: '10% off', body: '', button: 'Get it on WhatsApp', badge: '10% OFF', fine_print: '', phone: false,
        pages: { mode: 'all', patterns: [] }, devices: 'all', seconds: 5, scroll: null, repeat_days: 7 }],
      labels: { close: 'Close', phone: 'Your phone number (optional)', retry: 'WhatsApp could not be opened. Please try again.' }, color: null, on_color: null });
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(response.headers.get('vary')).toBe('Origin, Accept-Language');
    expect((await get({ origin: 'https://evil.test' })).headers.get('access-control-allow-origin')).toBeNull();
    expect((await get({})).headers.get('access-control-allow-origin')).toBeNull();
    expect((await (await get({ 'accept-language': 'es' })).json()).labels.close).toBe('Cerrar');
  });

  it('answers 404 for a malformed or unknown key and 429 with Retry-After', async () => {
    expect((await get(undefined, 'wk_bad')).status).toBe(404);
    mocks.widgetGate.mockResolvedValue(null);
    expect((await get()).status).toBe(404);
    mocks.widgetGate.mockResolvedValue(GATE);
    h.limitList.mockReturnValue(limited);
    const response = await get();
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(h.list).not.toHaveBeenCalled();
  });
});

describe('[SEC-01] POST a code', () => {
  it('answers 201 with a wa.me address, readable only by the site that asked', async () => {
    const response = await post(JSON.stringify({ path: '/shop', phone: '+91 98000 11111' }));
    expect(response.status).toBe(201);
    expect((await response.json()).url).toMatch(/^https:\/\/wa\.me\//);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(response.headers.get('vary')).toBe('Origin');
    expect(h.mint).toHaveBeenCalledWith({ accountId: GATE.accountId, widgetId: GATE.widgetId, popupId: POPUP, path: '/shop', typedPhone: '+91 98000 11111',
      limitWidget: expect.any(Function) });
  });

  it('works with an empty body, and nothing else in the body is passed on', async () => {
    expect((await post('')).status).toBe(201);
    await post(JSON.stringify({ number: '911', whatsapp_config_id: 'x', to: '911', url: 'https://evil.test' }));
    expect(JSON.stringify(h.mint.mock.calls)).not.toMatch(/911|evil/);
  });

  it.each([[{ origin: 'https://evil.test' }], [{}], [{ origin: 'null' }]])('refuses the origin %o with 403 and makes no code', async (headers) => {
    const response = await post('{}', headers as Record<string, string>);
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(h.mint).not.toHaveBeenCalled();
  });

  it('refuses a body over 16 KB', async () => {
    expect((await post(JSON.stringify({ path: 'x'.repeat(17_000) }))).status).toBe(413);
    expect(h.mint).not.toHaveBeenCalled();
  });

  it('answers 429 for the visitor\'s address and for the widget', async () => {
    h.limitIp.mockResolvedValue(limited);
    const byIp = await post();
    expect(byIp.status).toBe(429);
    expect(Number(byIp.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(h.mint).not.toHaveBeenCalled();
    h.limitIp.mockResolvedValue(null);
    h.limitWidget.mockResolvedValue(limited);
    expect((await post()).status).toBe(429);
  });

  it('answers 404 for a malformed, unknown or switched-off pop-up and for an unknown widget', async () => {
    expect((await post('{}', undefined, 'nope')).status).toBe(404);
    expect(h.mint).not.toHaveBeenCalled();
    h.mint.mockResolvedValue(null);
    expect((await post()).status).toBe(404);
    mocks.widgetGate.mockResolvedValue(null);
    expect((await post()).status).toBe(404);
  });

  it('logs an error by its name only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.mint.mockRejectedValue(new Error('row with +919800011111'));
    expect((await post(JSON.stringify({ phone: '+919800011111' }))).status).toBe(500);
    expect(JSON.stringify(log.mock.calls)).not.toContain('98000');
    log.mockRestore();
  });
});
