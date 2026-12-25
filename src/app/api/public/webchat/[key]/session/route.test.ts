import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calledAny, expectNoLeak, GATE, KEY, mocks, params, post, resetMocks, TOKEN } from '../../_lib/route-mocks';

vi.mock('@/lib/webchat/public-config', async (orig) => ({ ...(await orig<object>()), widgetGate: (...a: unknown[]) => mocks.widgetGate(...a) }));
vi.mock('@/lib/webchat/ingest', async (orig) => ({ ...(await orig<object>()), openSession: (...a: unknown[]) => mocks.openSession(...a) }));
vi.mock('@/lib/webchat/limits', () => ({ limitBurst: (...a: unknown[]) => mocks.limitBurst(...a), limitSessionIp: (...a: unknown[]) => mocks.limitSessionIp(...a),
  limitSessionVisitor: (...a: unknown[]) => mocks.limitSessionVisitor(...a) }));

import { WebchatPublicError, WebchatRateLimited } from '@/lib/webchat/ingest';
import { POST } from './route';

const body = { page_url: 'https://shop.example.com/pricing?utm_source=x', referrer: 'https://google.com/' };
const call = (b: unknown = body, headers: Record<string, string> = {}) => POST(post(`${KEY}/session`, b, headers), params());

beforeEach(() => {
  resetMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://app.test');
  mocks.openSession.mockResolvedValue({ visitorToken: TOKEN, hasChat: false, created: true });
});
afterEach(() => vi.unstubAllEnvs());

describe('[SEC-01] POST /api/public/webchat/[key]/session', () => {
  it('answers 404 before anything while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'false');
    expect((await call()).status).toBe(404);
    expect(calledAny()).toBe(false);
  });

  it('refuses a foreign Origin or a cross-site request with 403', async () => {
    expect((await call(body, { origin: 'https://evil.test' })).status).toBe(403);
    const cross = await call(body, { 'sec-fetch-site': 'cross-site' });
    expect(cross.status).toBe(403);
    expect(await cross.json()).toEqual({ code: 'forbidden' });
    expect(mocks.openSession).not.toHaveBeenCalled();
  });

  it('refuses a body over 16 KB (413) and a non-object body (400)', async () => {
    expect((await call({ page_url: 'https://shop.example.com/', pad: 'x'.repeat(16_400) })).status).toBe(413);
    expect((await call('[1,2]')).status).toBe(400);
    expect((await call('not json')).status).toBe(400);
    expect((await call({ page_url: 'javascript:alert(1)' })).status).toBe(400);
  });

  it('creates a visitor and returns its token once (201)', async () => {
    const response = await call();
    expect(response.status).toBe(201);
    await expectNoLeak(response);
    expect(await response.json()).toEqual({ visitor_token: TOKEN, has_chat: false });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const input = mocks.openSession.mock.calls[0][0];
    expect(input).toMatchObject({ tokenHash: null, referrerHost: 'google.com',
      page: { pageUrl: 'https://shop.example.com/pricing', host: 'shop.example.com' } });
  });

  it('passes the device, browser and country of the visit, never the raw headers (v1.2-w8)', async () => {
    const headers = { 'user-agent': 'Mozilla/5.0 (Linux; Android 10; K) Chrome/131.0.0.0 Mobile Safari/537.36', 'cf-ipcountry': 'in' };
    await call(body, headers);
    expect(mocks.openSession.mock.calls[0][0].client).toEqual({ device: 'mobile', browser: 'chrome', country: null });
    vi.stubEnv('GEO_COUNTRY_HEADER', 'CF-IPCountry');
    await call(body, headers);
    expect(mocks.openSession.mock.calls[1][0].client).toEqual({ device: 'mobile', browser: 'chrome', country: 'IN' });
    expect(JSON.stringify(mocks.openSession.mock.calls)).not.toContain('Mozilla');
  });

  it('left-c: takes the country from the device time zone only when the network gives none; a bad one is ignored', async () => {
    const country = async (time_zone: unknown, headers: Record<string, string> = {}) => {
      mocks.openSession.mockClear();
      expect((await call({ ...body, time_zone }, headers)).status).toBe(201);
      const input = mocks.openSession.mock.calls[0][0];
      expect(JSON.stringify(input)).not.toMatch(/Asia|time_zone/);
      return input.client.country;
    };
    expect(await country('Asia/Calcutta')).toBe('IN');
    for (const bad of [undefined, null, 7, {}, 'Mars/Base', 'x'.repeat(5000), "Asia/Kolkata' OR 1=1"]) expect(await country(bad), String(bad)).toBeNull();
    vi.stubEnv('GEO_COUNTRY_HEADER', 'CF-IPCountry');
    expect(await country('Asia/Calcutta', { 'cf-ipcountry': 'us' })).toBe('US');
    expect(await country('Asia/Calcutta', { 'cf-ipcountry': 'XX' })).toBe('IN');
    expect((await call({ ...body, time_zone: 'x'.repeat(16_400) })).status).toBe(413);
  });

  it('resumes a known visitor (200 has_chat) passing only the token hash', async () => {
    mocks.openSession.mockResolvedValue({ hasChat: true, created: false });
    const response = await call(body, { authorization: `Bearer ${TOKEN}` });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ has_chat: true });
    expect(mocks.openSession.mock.calls[0][0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(mocks.openSession.mock.calls[0][0])).not.toContain(TOKEN);
  });

  it('answers a filled honeypot with success and writes nothing', async () => {
    const response = await call({ ...body, website: 'http://spam' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ has_chat: false });
    expect(mocks.openSession).not.toHaveBeenCalled();
  });

  it('maps refusals to code-only bodies', async () => {
    mocks.openSession.mockRejectedValueOnce(new WebchatPublicError('domain_not_allowed'));
    const domain = await call();
    expect(domain.status).toBe(403);
    expect(await domain.json()).toEqual({ code: 'domain_not_allowed' });
    mocks.openSession.mockRejectedValueOnce(new WebchatRateLimited({ success: false, remaining: 0, reset: Date.now() + 5000, limit: 30 }));
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    // The per-IP limit runs in the route, before any transaction is opened.
    mocks.openSession.mockClear();
    mocks.limitSessionIp.mockResolvedValueOnce({ success: false, remaining: 0, reset: Date.now() + 5000, limit: 30 });
    expect((await call()).status).toBe(429);
    expect(mocks.openSession).not.toHaveBeenCalled();
    mocks.widgetGate.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });
});

describe('[SEC-01] POST session page_agent (v1.5-j)', () => {
  const AGENT = '44444444-4444-4444-8444-444444444444';
  const rules = [
    { pattern: '/blog/*', agent_id: AGENT, greeting: null, starters: [] },
    { pattern: '/pricing*', agent_id: AGENT, greeting: 'Questions about plans?', starters: ['Which plan?', 'Is there a trial?'] },
  ];
  const aiGate = (over: Record<string, unknown> = {}) => ({ ...GATE, allowedDomains: ['shop.example.com'], aiReplies: true, aiName: null,
    aiAvatar: null, agentRules: rules, ...over });
  beforeEach(() => vi.stubEnv('WEBCHAT_AI_ENABLED', 'true'));

  it('adds the matching rule\'s greeting and starters to the 201 and the 200 answers, never ids or patterns', async () => {
    mocks.widgetGate.mockResolvedValue(aiGate());
    const created = await call();
    const text = await created.text();
    expect(JSON.parse(text)).toEqual({ visitor_token: TOKEN, has_chat: false,
      page_agent: { greeting: 'Questions about plans?', starters: ['Which plan?', 'Is there a trial?'] } });
    expect(text).not.toContain(AGENT);
    expect(text).not.toContain('/pricing*');
    mocks.openSession.mockResolvedValue({ hasChat: true, created: false });
    expect(await (await call(body, { authorization: `Bearer ${TOKEN}` })).json()).toMatchObject({ has_chat: true,
      page_agent: { greeting: 'Questions about plans?' } });
  });

  it('leaves the answer exactly as before when the switch or AI replies are off, nothing matches or the rule has no texts', async () => {
    const plain = { visitor_token: TOKEN, has_chat: false };
    mocks.widgetGate.mockResolvedValue(aiGate({ aiReplies: false }));
    expect(await (await call()).json()).toEqual(plain);
    mocks.widgetGate.mockResolvedValue(aiGate());
    expect(await (await call({ page_url: 'https://shop.example.com/about' })).json()).toEqual(plain);
    expect(await (await call({ page_url: 'https://shop.example.com/blog/a' })).json()).toEqual(plain);
    vi.stubEnv('WEBCHAT_AI_ENABLED', '');
    expect(await (await call()).json()).toEqual(plain);
  });

  it('still refuses a page whose domain is not allowed (403), with no page_agent', async () => {
    mocks.widgetGate.mockResolvedValue(aiGate());
    mocks.openSession.mockRejectedValue(new WebchatPublicError('domain_not_allowed'));
    const response = await call({ page_url: 'https://evil.example.org/pricing' });
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).not.toContain('page_agent');
  });
});
