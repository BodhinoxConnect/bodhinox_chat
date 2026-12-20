import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calledAny, GATE, KEY, mocks, resetMocks } from '../../../_lib/route-mocks';

const h = vi.hoisted(() => ({ stream: vi.fn(), limitMedia: vi.fn() }));
vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a), limitMedia: (...a: unknown[]) => h.limitMedia(...a) }));
vi.mock('@/app/api/public/store/_lib/media', () => ({ streamShopMedia: (...a: unknown[]) => h.stream(...a) }));

import { GET } from './route';

const LAUNCHER = '99999999-9999-4999-8999-99999999999a', AVATAR = '88888888-8888-4888-8888-888888888888', OTHER = '77777777-7777-4777-8777-777777777777';
const get = (mediaId: string, key = KEY) =>
  GET(new Request(`https://app.test/api/public/webchat/${key}/asset/${mediaId}`), { params: Promise.resolve({ key, mediaId }) });

beforeEach(() => {
  resetMocks();
  mocks.widgetGate.mockResolvedValue({ ...GATE, appearance: { ...GATE.appearance, launcher_image: LAUNCHER, avatar: AVATAR } });
  h.limitMedia.mockReset().mockReturnValue(null);
  h.stream.mockReset().mockImplementation(async () => new Response('png', { status: 200, headers: { 'Content-Type': 'image/png',
    'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" } }));
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

const refused = async (response: Response) => {
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: 'not_found' });
};

describe('[SEC-01] GET /api/public/webchat/[key]/asset/[mediaId]', () => {
  it('answers 404 before any lookup or limit while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    await refused(await get(LAUNCHER));
    expect(calledAny()).toBe(false);
    expect(h.stream).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed key or id, a closed gate, and any picture the widget does not name, without reading it', async () => {
    await refused(await get(LAUNCHER, 'wk_bad'));
    expect(mocks.widgetGate).not.toHaveBeenCalled();
    for (const id of ['x', '', OTHER, `${LAUNCHER}x`, 'null']) await refused(await get(id));
    mocks.widgetGate.mockResolvedValue(null);
    await refused(await get(LAUNCHER));
    expect(h.stream).not.toHaveBeenCalled();
  });

  it('serves both named pictures from the widget\'s workspace, loadable cross-origin and cacheable for a day', async () => {
    for (const id of [LAUNCHER, AVATAR, LAUNCHER.toUpperCase()]) {
      const response = await get(id);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('png');
      expect(h.stream).toHaveBeenLastCalledWith(GATE.accountId, null, id.toLowerCase());
      expect(Object.fromEntries(response.headers)).toMatchObject({ 'content-type': 'image/png', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'cross-origin', 'cache-control': 'public, max-age=86400' });
    }
  });

  it('turns every other answer, and an error, into the same 404', async () => {
    h.stream.mockResolvedValueOnce(new Response('shop', { status: 404 }));
    await refused(await get(LAUNCHER));
    h.stream.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: 'https://x' } }));
    await refused(await get(LAUNCHER));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.stream.mockRejectedValueOnce(new Error('secret key'));
    await refused(await get(LAUNCHER));
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
    log.mockRestore();
  });

  it('answers 429 when the media limit is spent', async () => {
    h.limitMedia.mockReturnValue({ success: false, remaining: 0, reset: Date.now() + 30_000, limit: 240 });
    expect((await get(LAUNCHER)).status).toBe(429);
    expect(h.stream).not.toHaveBeenCalled();
  });
});

describe('[SEC-01] asset route: the AI avatar (v1.5-j)', () => {
  it('serves the AI avatar only while the gate names it; other ids stay 404', async () => {
    mocks.widgetGate.mockResolvedValue({ ...GATE, aiAvatar: OTHER });
    expect((await get(OTHER)).status).toBe(200);
    expect(h.stream).toHaveBeenLastCalledWith(GATE.accountId, null, OTHER);
    await refused(await get(LAUNCHER));
    h.stream.mockClear();
    mocks.widgetGate.mockResolvedValue({ ...GATE, aiAvatar: null });
    await refused(await get(OTHER));
    await refused(await get('null'));
    expect(h.stream).not.toHaveBeenCalled();
  });
});
