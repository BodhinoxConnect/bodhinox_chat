import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.4-e: the route decision, what counts as "endpoint refused", and how many requests each outcome makes (real
// meta-api client, fetch faked). The database side is covered in marketing-route.integration.test.ts.

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  reads: 0,
  refusals: [] as unknown[],
  termsAlerts: 0,
  readFails: false,
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('UPDATE whatsapp_config')) { h.refusals.push(values[0]); return []; }
      if (sql.includes('display_name')) { h.termsAlerts += 1; return []; }
      h.reads += 1;
      if (h.readFails) throw new Error('database down');
      return h.row ? [h.row] : [];
    },
  }),
}));

import { MetaApiError } from './meta-api';
import {
  chooseTemplateRoute, isMarketingRouteRefusal, isMarketingTemplateRefusal, marketingApiEnabled, sendTemplateRouted, shouldUseMarketingRoute, type MarketingNumberState, type MarketingRouteCache,
} from './marketing-route';

const NOW = new Date('2027-02-21T12:00:00Z');
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 3600_000);
const number = (over: Partial<MarketingNumberState> = {}): MarketingNumberState =>
  ({ enabled: true, activitySharing: false, status: 'ONBOARDED', refusedAt: null, ...over });
const decide = (over: Partial<Parameters<typeof shouldUseMarketingRoute>[0]> = {}) =>
  shouldUseMarketingRoute({ switchOn: true, category: 'Marketing', recipient: '919800000201', number: number(), now: NOW, ...over });

describe('shouldUseMarketingRoute', () => {
  it('is true only when everything holds', () => {
    expect(decide()).toBe(true);
    expect(decide({ category: 'MARKETING' })).toBe(true);
    expect(decide({ category: 'marketing' })).toBe(true);
  });

  it.each([
    ['switch off', { switchOn: false }],
    ['utility', { category: 'UTILITY' }],
    ['authentication', { category: 'Authentication' }],
    ['no local template', { category: undefined }],
    ['business-scoped user id', { recipient: 'IN.1234567890' }],
    ['number not found', { number: null }],
    ['number setting off', { number: number({ enabled: false }) }],
    ['only eligible', { number: number({ status: 'ELIGIBLE' }) }],
    ['status not known', { number: number({ status: null }) }],
    ['refused an hour ago', { number: number({ refusedAt: hoursAgo(1) }) }],
  ])('is false with %s', (_name, over) => {
    expect(decide(over)).toBe(false);
  });

  it('is true again once the refusal is older than 24 hours', () => {
    expect(decide({ number: number({ refusedAt: hoursAgo(25) }) })).toBe(true);
  });

  it('reads the switch as exactly "true"', () => {
    expect(marketingApiEnabled({ WHATSAPP_MARKETING_API_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', 'false']) expect(marketingApiEnabled({ WHATSAPP_MARKETING_API_ENABLED: value })).toBe(false);
  });
});

const metaError = (httpStatus: number, code: number | null = null, subcode: number | null = null) => new MetaApiError('refused', { httpStatus, code, subcode });

describe('isMarketingRouteRefusal', () => {
  it.each([[404, null, null], [400, 100, 33], [400, 3, null], [403, 10, null], [403, 200, null], [400, 2500, null]])(
    'HTTP %s code %s subcode %s means the endpoint is not usable', (status, code, subcode) => {
      expect(isMarketingRouteRefusal(metaError(status, code, subcode))).toBe(true);
    });

  it.each([
    [400, 131063], [400, 131026], [400, 131049], [400, 130429], [400, 131048], [404, 131026], [400, 190], [401, null], [400, 100],
    [429, null], [429, 4], [404, 4], [404, 2], [408, null], [500, null], [500, 10], [503, 3],
  ])('HTTP %s code %s does not', (status, code) => {
    expect(isMarketingRouteRefusal(metaError(status, code))).toBe(false);
  });

  it('a timeout or any other error never does', () => {
    expect(isMarketingRouteRefusal(new DOMException('timed out', 'TimeoutError'))).toBe(false);
    expect(isMarketingRouteRefusal(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(isMarketingRouteRefusal(new TypeError('fetch failed'))).toBe(false);
  });
});

describe('isMarketingTemplateRefusal', () => {
  it.each([131055, 134100, 134101, 134102])('%s with a 4xx is about the template, not the endpoint', (code) => {
    expect(isMarketingTemplateRefusal(metaError(400, code))).toBe(true);
    expect(isMarketingRouteRefusal(metaError(400, code))).toBe(false);
    for (const status of [401, 408, 429, 500, 503]) expect(isMarketingTemplateRefusal(metaError(status, code)), String(status)).toBe(false);
  });

  it('nothing else is', () => {
    for (const code of [null, 100, 131063, 131026, 131049, 130429]) expect(isMarketingTemplateRefusal(metaError(400, code)), String(code)).toBe(false);
    expect(isMarketingTemplateRefusal(new DOMException('timed out', 'TimeoutError'))).toBe(false);
  });
});

describe('sendTemplateRouted', () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const args = { phoneNumberId: '106540352242922', accessToken: 'test-only-token', to: '919800000201', templateName: 'sale' };
  const send = (category: string | null = 'Marketing', cache?: MarketingRouteCache, to = args.to) =>
    sendTemplateRouted({ ...args, to }, { accountId: 'a', category, cache });
  const ok = (id = 'wamid.1') => Response.json({ messages: [{ id }] });
  const refused = (status: number, code?: number) => Response.json({ error: { message: 'no', ...(code ? { code } : {}) } }, { status });
  const paths = () => fetchMock.mock.calls.map(([url]) => url.split('/').pop());

  beforeEach(() => {
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockReset();
    Object.assign(h, { row: { enabled: true, sharing: true, status: 'ONBOARDED', refused_at: null }, reads: 0, refusals: [], termsAlerts: 0, readFails: false });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('sends an eligible marketing template on the marketing route with the number\'s sharing choice', async () => {
    fetchMock.mockResolvedValueOnce(ok());
    expect(await send()).toEqual({ messageId: 'wamid.1', route: 'marketing_api' });
    expect(paths()).toEqual(['marketing_messages']);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ product_policy: 'CLOUD_API_FALLBACK', message_activity_sharing: true });
  });

  // Backlog 70 b. Meta documents the field for `/messages`; the marketing route is taken to answer in the same form.
  it('says when Meta holds the message, on both routes; any other answer, or none, is not held', async () => {
    const answer = (status?: unknown) => Response.json({ messages: [{ id: 'wamid.1', ...(status === undefined ? {} : { message_status: status }) }] });
    for (const [category, route] of [['Marketing', { route: 'marketing_api' }], ['Utility', {}]] as const) {
      fetchMock.mockResolvedValueOnce(answer('held_for_quality_assessment'));
      expect(await send(category)).toEqual({ messageId: 'wamid.1', ...route, held: true });
      for (const status of ['accepted', undefined, null, 'paused', true]) {
        fetchMock.mockResolvedValueOnce(answer(status));
        expect(await send(category)).toEqual({ messageId: 'wamid.1', ...route });
      }
    }
  });

  it.each([['Utility'], ['Authentication'], [null]])('%s never uses the route and reads no state', async (category) => {
    fetchMock.mockResolvedValueOnce(ok());
    expect(await send(category)).toEqual({ messageId: 'wamid.1' });
    expect(paths()).toEqual(['messages']);
    expect(h.reads).toBe(0);
  });

  it('a business-scoped user id uses the normal route and reads no state', async () => {
    fetchMock.mockResolvedValueOnce(ok());
    await send('Marketing', undefined, 'IN.1234567890');
    expect(paths()).toEqual(['messages']);
    expect(h.reads).toBe(0);
  });

  it('switch off: one normal request and no state read', async () => {
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', '');
    fetchMock.mockResolvedValueOnce(ok());
    expect(await send()).toEqual({ messageId: 'wamid.1' });
    expect(paths()).toEqual(['messages']);
    expect(h.reads).toBe(0);
  });

  it('a failed state read sends on the normal route', async () => {
    h.readFails = true;
    fetchMock.mockResolvedValueOnce(ok());
    expect(await send()).toEqual({ messageId: 'wamid.1' });
    expect(paths()).toEqual(['messages']);
  });

  it('a refused endpoint falls back once, records the refusal, and later recipients skip the route', async () => {
    const cache: MarketingRouteCache = {};
    fetchMock.mockResolvedValueOnce(refused(404)).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok('wamid.2'));
    expect(await send('Marketing', cache)).toEqual({ messageId: 'wamid.1' });
    expect(paths()).toEqual(['marketing_messages', 'messages']);
    expect(h.refusals).toEqual([null]);
    expect(await send('Marketing', cache)).toEqual({ messageId: 'wamid.2' });
    expect(paths()).toEqual(['marketing_messages', 'messages', 'messages']);
    expect(h.reads).toBe(1);
    expect(h.refusals).toHaveLength(1);
  });

  it('an unclear result is never sent again on the normal route', async () => {
    const timeout = new DOMException('timed out', 'TimeoutError');
    fetchMock.mockRejectedValueOnce(timeout);
    await expect(send()).rejects.toBe(timeout);
    fetchMock.mockResolvedValueOnce(refused(500, 131000));
    await expect(send()).rejects.toMatchObject({ httpStatus: 500 });
    // Accepted, but the answer cannot be read: the message may be out.
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(send()).rejects.toThrow();
    expect(paths()).toEqual(['marketing_messages', 'marketing_messages', 'marketing_messages']);
    expect(h.refusals).toEqual([]);
  });

  it.each([131055, 134100, 134101, 134102])('a template refused with %s falls back once without pausing the number', async (code) => {
    const cache: MarketingRouteCache = {};
    fetchMock.mockResolvedValueOnce(refused(400, code)).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok('wamid.2'));
    expect(await send('Marketing', cache)).toEqual({ messageId: 'wamid.1' });
    expect(paths()).toEqual(['marketing_messages', 'messages']);
    expect(await send('Marketing', cache)).toEqual({ messageId: 'wamid.2' });
    expect(paths()).toEqual(['marketing_messages', 'messages', 'messages']);
    expect(h.refusals).toEqual([]);
    expect(cache.state?.refusedAt).toBeNull();
  });

  it('a template code with a 5xx is unclear: no second request', async () => {
    fetchMock.mockResolvedValueOnce(refused(500, 134101));
    await expect(send()).rejects.toMatchObject({ httpStatus: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('terms not accepted (131063) alerts once per pass, without a fallback or a pause', async () => {
    const cache: MarketingRouteCache = {};
    fetchMock.mockImplementation(async () => refused(400, 131063));
    await expect(send('Marketing', cache)).rejects.toMatchObject({ code: 131063 });
    await expect(send('Marketing', cache)).rejects.toMatchObject({ code: 131063 });
    expect(paths()).toEqual(['marketing_messages', 'marketing_messages']);
    expect(h.refusals).toEqual([]);
    expect(cache.state?.refusedAt).toBeNull();
    expect(h.termsAlerts).toBe(1);
  });

  it('a throttle is not retried here and records nothing', async () => {
    fetchMock.mockResolvedValueOnce(refused(400, 130429));
    await expect(send()).rejects.toMatchObject({ code: 130429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.refusals).toEqual([]);
  });
});

describe('chooseTemplateRoute (fix-f)', () => {
  const recent = (hours: number) => new Date(Date.now() - hours * 3600_000);
  const choose = async (over: Partial<Parameters<typeof chooseTemplateRoute>[0]> = {}) => (await chooseTemplateRoute({
    accountId: 'a', phoneNumberId: 'p', category: 'MARKETING', recipient: '919800000201', cache: { state: number() }, ...over,
  })).marketing;

  beforeEach(() => {
    h.reads = 0;
    h.readFails = false;
    h.row = { enabled: true, sharing: false, status: 'ONBOARDED', refused_at: null };
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { h.readFails = false; vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('picks the route for a marketing template to a phone, also a day after a refusal', async () => {
    expect(await choose()).toBe(true);
    expect(await choose({ cache: { state: number({ refusedAt: recent(25) }) } })).toBe(true);
  });

  it.each([
    ['utility', { category: 'UTILITY' }],
    ['authentication', { category: 'AUTHENTICATION' }],
    ['null category', { category: null }],
    ['no category', { category: undefined }],
    ['a business-scoped user id', { recipient: 'IN.1234567890' }],
    ['a refusal an hour ago', { cache: { state: number({ refusedAt: recent(1) }) } }],
    ['an account not onboarded', { cache: { state: number({ status: 'ELIGIBLE' }) } }],
    ['no number row', { cache: { state: null } }],
  ])('keeps the normal route with %s', async (_name, over) => {
    expect(await choose(over)).toBe(false);
  });

  it.each([undefined, 'TRUE', '1'])('with the switch %s it never reads the database', async (value) => {
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', value);
    expect(await choose({ cache: undefined })).toBe(false);
    expect(h.reads).toBe(0);
  });

  it('reads the number once per cache', async () => {
    const cache: MarketingRouteCache = {};
    expect(await choose({ cache })).toBe(true);
    expect(await choose({ cache })).toBe(true);
    expect(h.reads).toBe(1);
  });

  it('a failed read means the normal route', async () => {
    h.readFails = true;
    const cache: MarketingRouteCache = {};
    expect(await choose({ cache })).toBe(false);
    expect(cache.state).toBeNull();
  });
});
