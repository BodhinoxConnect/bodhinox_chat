import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calledAny, KEY, mocks, params, post, resetMocks, TOKEN } from '../../_lib/route-mocks';

vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/ingest', async (orig) => ({ ...(await orig<object>()), markVisitorRead: (...a: unknown[]) => mocks.markVisitorRead(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a), limitRead: (...a: unknown[]) => mocks.limitRead(...a) }));

import { POST } from './route';

const auth = { authorization: `Bearer ${TOKEN}` };
const call = (b: unknown = {}, headers: Record<string, string> = auth) => POST(post(`${KEY}/read`, b, headers), params());

beforeEach(() => {
  resetMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://app.test');
  mocks.markVisitorRead.mockResolvedValue(1);
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] POST /api/public/webchat/[key]/read', () => {
  it('answers 404 before anything while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect((await call()).status).toBe(404);
    expect(calledAny()).toBe(false);
  });

  it('checks Origin, body, token and limits in order', async () => {
    expect((await call({}, { ...auth, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await call({ pad: 'x'.repeat(17_000) })).status).toBe(413);
    expect((await call('[]')).status).toBe(400);
    expect((await call({}, {})).status).toBe(401);
    mocks.limitRead.mockReturnValueOnce({ success: false, remaining: 0, reset: Date.now() + 1000, limit: 60 });
    expect((await call()).status).toBe(429);
    expect(mocks.markVisitorRead).not.toHaveBeenCalled();
  });

  it('marks read with the token hash only and answers { ok:true }', async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(JSON.stringify(mocks.markVisitorRead.mock.calls[0][0])).not.toContain(TOKEN);
  });
});
