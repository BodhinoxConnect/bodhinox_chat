// /api/account/ip-allowlist (v1.4-s). Real RLS: src/lib/auth/ip-allowlist.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'owner', session: vi.fn(), mutation: vi.fn(), load: vi.fn(), save: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, resolveEnrollmentSession: vi.fn(), assertMutation: h.mutation }));
vi.mock('@/lib/auth/ip-allowlist', async (original) => ({ ...(await original<typeof import('@/lib/auth/ip-allowlist')>()), loadIpAllowlist: h.load, saveIpAllowlist: h.save }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
import { ForbiddenError } from '@/lib/auth/errors';
import { GET, PUT } from './route';

const url = 'https://crm.test/api/account/ip-allowlist';
const from = (ip: string | null = '203.0.113.9') => (ip ? { 'x-real-ip': ip } : undefined);
const get = (ip?: string | null) => GET(new Request(url, { headers: from(ip) }));
const put = (body: unknown, ip?: string | null) => PUT(new Request(url, { method: 'PUT', headers: from(ip), body: JSON.stringify(body) }));
const entry = (range: string, label = '') => ({ range, label });
const list = (...ranges: string[]) => ({ enabled: true, applyToApiKeys: false, entries: ranges.map((range) => entry(range)) });
const tenant = { accountId: 'a', userId: 'u', role: 'owner' };
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('IP_ALLOWLIST_ENABLED', 'true');
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
  h.role = 'owner';
  h.session.mockImplementation(async () => ({ userId: 'u', accountId: 'a', sessionId: 's', role: h.role }));
  h.mutation.mockResolvedValue(undefined);
  h.load.mockResolvedValue({ enabled: false, applyToApiKeys: false, entries: [] });
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('allowed addresses of a workspace', () => {
  it('is 404 with the switch off, before the session is read', async () => {
    vi.stubEnv('IP_ALLOWLIST_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect((await put(list('203.0.113.9'))).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });
  it.each([['viewer', 403, 403], ['agent', 403, 403], ['admin', 200, 403], ['owner', 200, 200]])('%s: read %i, save %i', async (role, read, save) => {
    h.role = role;
    expect((await get()).status).toBe(read);
    expect((await put(list('203.0.113.9'))).status).toBe(save);
    expect(h.save).toHaveBeenCalledTimes(save === 200 ? 1 : 0);
  });
  it('says which address the caller has, and what to add for it', async () => {
    expect(await (await get()).json()).toEqual({ enabled: false, applyToApiKeys: false, entries: [], currentIp: '203.0.113.9', suggestedRange: '203.0.113.9/32' });
    expect(await (await get('2001:db8:1:2::9')).json()).toMatchObject({ currentIp: '2001:db8:1:2::9', suggestedRange: '2001:db8:1:2::/64' });
    expect(await (await get(null)).json()).toMatchObject({ currentIp: null, suggestedRange: null });
  });
  it('saves the whole list, normalised, without repeats', async () => {
    const response = await put({ enabled: true, applyToApiKeys: true, entries: [entry('203.0.113.0/24', ' Office '), entry('198.51.100.7'), entry('198.51.100.7/32', 'again')] });
    const saved = { enabled: true, applyToApiKeys: true, entries: [entry('203.0.113.0/24', 'Office'), entry('198.51.100.7/32')] };
    expect(await response.json()).toEqual({ ...saved, currentIp: '203.0.113.9', suggestedRange: '203.0.113.9/32' });
    expect(h.save).toHaveBeenCalledWith(tenant, saved);
  });
  it('names the entry that is not an address', async () => {
    const response = await put(list('203.0.113.9', '0.0.0.0/0'));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatchObject({ code: 'invalid_range', index: 1 });
    expect(h.save).not.toHaveBeenCalled();
  });
  it('an owner cannot lock themself out', async () => {
    const refused = async (body: unknown, ip?: string | null) => { const r = await put(body, ip); return [r.status, (await r.json()).error.code]; };
    expect(await refused(list())).toEqual([409, 'list_empty']);
    expect(await refused(list('203.0.113.9'), null)).toEqual([409, 'ip_unknown']);
    expect(await refused(list('198.51.100.0/24'))).toEqual([409, 'current_ip_excluded']);
    expect(h.save).not.toHaveBeenCalled();
    // Turned off, the list applies to nobody: any content may be saved from anywhere.
    expect((await put({ ...list('198.51.100.0/24'), enabled: false }, null)).status).toBe(200);
    expect((await put({ ...list(), enabled: false })).status).toBe(200);
  });
  it('checks CSRF, the body and the rate limit first', async () => {
    const many = list(...Array.from({ length: 51 }, (_, i) => `203.0.113.${i}`));
    for (const body of [{}, many, { ...list('203.0.113.9'), extra: 1 }, { ...list(), entries: [{ range: '203.0.113.9' }] }, { ...list(), entries: [entry('203.0.113.9', 'x'.repeat(61))] }])
      expect((await put(body)).status).toBe(400);
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put(list('203.0.113.9'))).status).toBe(429);
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await put(list('203.0.113.9'))).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
});
