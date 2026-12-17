// The anonymous status page routes (v1.4-n): 404 unless the page is served in the app; subscribe answers the same for every
// address and is limited per caller, per inbox and overall; unsubscribe works as mail providers post it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ refuse: new Set<string>(), keys: [] as string[], subscribe: vi.fn(), confirm: vi.fn(), unsubscribe: vi.fn() }));
vi.mock('@/lib/rate-limit', async (orig) => ({
  ...(await orig<object>()),
  checkRateLimit: async (key: string) => { h.keys.push(key); return { success: ![...h.refuse].some((x) => key.startsWith(x)) }; },
}));
vi.mock('@/lib/status/subscribers', async (orig) => ({ ...(await orig<object>()), subscribe: h.subscribe, confirm: h.confirm, unsubscribe: h.unsubscribe }));

import { confirmToken, unsubscribeToken } from '@/lib/status/tokens';
import { POST as CONFIRM } from './confirm/route';
import { POST as SUBSCRIBE } from './subscribe/route';
import { GET as UNSUBSCRIBE_GET, POST as UNSUBSCRIBE } from './unsubscribe/route';

const APP = 'https://app.example.test', ID = '44444444-4444-4444-8444-444444444444';
const request = (path: string, body: unknown, headers: Record<string, string> = { origin: APP }) =>
  new Request(`${APP}/api/public/status/${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

beforeEach(() => {
  vi.stubEnv('APP_URL', APP); vi.stubEnv('STATUS_PAGE_ENABLED', 'true');
  vi.stubEnv('SMTP_URL', 'smtp://127.0.0.1:1'); vi.stubEnv('AUTH_EMAIL_FROM', 'status@example.test');
  h.refuse.clear(); h.keys.length = 0; h.confirm.mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('public status routes', () => {
  it('are a 404 while the page is off or outside, and subscribe also without SMTP', async () => {
    const all = () => Promise.all([SUBSCRIBE(request('subscribe', { email: 'a@example.test' })), CONFIRM(request('confirm', { token: confirmToken(ID) })),
      UNSUBSCRIBE(request(`unsubscribe?t=${unsubscribeToken(ID)}`, '')), UNSUBSCRIBE_GET(new Request(`${APP}/api/public/status/unsubscribe?t=x`))]);
    vi.stubEnv('STATUS_PAGE_ENABLED', '');
    expect((await all()).map((r) => r.status)).toEqual([404, 404, 404, 404]);
    vi.stubEnv('STATUS_PAGE_ENABLED', 'true'); vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.test');
    expect((await all()).map((r) => r.status)).toEqual([404, 404, 404, 404]);
    vi.stubEnv('STATUS_PAGE_URL', ''); vi.stubEnv('SMTP_URL', '');
    expect((await SUBSCRIBE(request('subscribe', { email: 'a@example.test' }))).status).toBe(404);
    expect([h.subscribe, h.confirm, h.unsubscribe].every((f) => !f.mock.calls.length)).toBe(true);
  });

  it('subscribe refuses a missing or foreign Origin', async () => {
    for (const headers of [{}, { origin: 'https://evil.example' }] as Record<string, string>[])
      expect((await SUBSCRIBE(request('subscribe', { email: 'a@example.test' }, headers))).status).toBe(403);
    expect((await CONFIRM(request('confirm', { token: confirmToken(ID) }, {}))).status).toBe(403);
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('gives one answer for every address, a filled trap field and an inbox over its limit', async () => {
    const ok = await SUBSCRIBE(request('subscribe', { email: 'A.b+1@Gmail.com', locale: 'es' }));
    expect(h.subscribe).toHaveBeenCalledWith({ email: 'a.b+1@gmail.com', locale: 'es', trap: false });
    expect(h.keys).toContain('status-subscribe:inbox:ab@gmail.com');
    const trap = await SUBSCRIBE(request('subscribe', { email: 'a@example.test', website: 'https://x' }));
    h.refuse.add('status-subscribe:inbox:');
    const over = await SUBSCRIBE(request('subscribe', { email: 'a@example.test' }));
    for (const response of [ok, trap, over]) {
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(h.subscribe).toHaveBeenCalledTimes(1);
  });

  it('400 for a bad address, 429 over the caller and overall limits, and no internals in an error', async () => {
    expect((await SUBSCRIBE(request('subscribe', { email: 'nope' }))).status).toBe(400);
    expect((await SUBSCRIBE(request('subscribe', 'not json'))).status).toBe(400);
    for (const limit of ['status-subscribe:ip:', 'status-subscribe:all']) {
      h.refuse.clear(); h.refuse.add(limit);
      expect((await SUBSCRIBE(request('subscribe', { email: 'a@example.test' }))).status, limit).toBe(429);
    }
    expect(h.subscribe).not.toHaveBeenCalled();
    h.refuse.clear();
    h.subscribe.mockRejectedValueOnce(new Error('db.internal said a@example.test'));
    const failed = await SUBSCRIBE(request('subscribe', { email: 'a@example.test' }));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ code: 'error' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(/db\.internal|a@example/);
  });

  it('confirm needs our own unexpired token of a subscription that still exists', async () => {
    expect((await CONFIRM(request('confirm', { token: confirmToken(ID) }))).status).toBe(200);
    expect(h.confirm).toHaveBeenCalledWith(ID);
    expect((await CONFIRM(request('confirm', { token: unsubscribeToken(ID) }))).status).toBe(400);
    expect((await CONFIRM(request('confirm', { token: confirmToken(ID, Date.now() - 49 * 3_600_000) }))).status).toBe(400);
    h.confirm.mockResolvedValueOnce(false);
    expect((await CONFIRM(request('confirm', { token: confirmToken(ID) }))).status).toBe(400);
  });

  it('unsubscribe takes a mail provider post without Origin or cookies, and GET changes nothing', async () => {
    const token = unsubscribeToken(ID);
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    for (let i = 0; i < 2; i++) expect((await UNSUBSCRIBE(request(`unsubscribe?t=${token}`, 'List-Unsubscribe=One-Click', form))).status).toBe(200);
    expect(h.unsubscribe).toHaveBeenCalledWith(ID);
    expect((await UNSUBSCRIBE(request('unsubscribe?t=bad', '', form))).status).toBe(400);
    h.unsubscribe.mockClear();
    const opened = UNSUBSCRIBE_GET(new Request(`${APP}/api/public/status/unsubscribe?t=${token}`));
    expect(opened.status).toBe(303);
    expect(opened.headers.get('location')).toBe(`${APP}/status/unsubscribe?t=${token}`);
    expect(h.unsubscribe).not.toHaveBeenCalled();
  });
});
