import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const next = vi.hoisted(() => ({ headers: vi.fn() }));
vi.mock('next/headers', () => ({ headers: next.headers }));

import { currentRequestIp, normalizeIp, pageIpKey, requestIp, requestIpKey, setAuditIp } from './request-ip';
import { clientIp as bookingIp } from '@/app/api/public/booking/_lib/public';
import { clientIp as shopIp } from '@/app/api/public/shop/_lib/public';
import { hashRequestIp } from '@/lib/platform/audit';

const from = (headers: Record<string, string>) => new Request('https://app.test/x', { headers });
afterEach(() => {
  vi.unstubAllEnvs();
  next.headers.mockReset();
});

describe('requestIp', () => {
  it('trusts X-Real-IP over anything in X-Forwarded-For', () => {
    for (const forwarded of ['192.0.2.1', '192.0.2.1, 192.0.2.2', 'junk, 192.0.2.3', ''])
      expect(requestIp(from({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': forwarded })), forwarded).toBe('203.0.113.9');
    expect(requestIp(new Headers({ 'x-real-ip': '192.0.2.1, 203.0.113.9' }))).toBe('203.0.113.9');
  });
  it('without X-Real-IP uses the rightmost hop and ignores spoofed ones to its left', () => {
    expect(requestIp(from({ 'x-forwarded-for': '192.0.2.1, 203.0.113.9' }))).toBe('203.0.113.9');
    expect(requestIp(from({ 'x-forwarded-for': '203.0.113.9 , ' }))).toBe('203.0.113.9');
  });
  it('a malformed X-Real-IP gives null, never the forwarded value', () => {
    expect(requestIp(from({ 'x-real-ip': 'nonsense', 'x-forwarded-for': '203.0.113.9' }))).toBeNull();
  });
  it('gives null for garbage', () => {
    for (const bad of ['', ' ', 'unknown', '999.1.1.1', '1.2.3', '1.2.3.0/24', 'fe80::1%eth0', 'a'.repeat(500), '[203.0.113.9', "1.2.3.4'; --"])
      expect(normalizeIp(bad), bad).toBeNull();
    expect(requestIp(from({}))).toBeNull();
  });
  it('drops the port, brackets, IPv4-mapped prefix and case', () => {
    expect(normalizeIp('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(normalizeIp('[::FFFF:203.0.113.9]:80')).toBe('203.0.113.9');
    for (const hex of ['::ffff:cb00:7109', '::FFFF:CB00:7109', '[::ffff:cb00:7109]:443', '0:0:0:0:0:ffff:cb00:7109'])
      expect(normalizeIp(hex), hex).toBe('203.0.113.9');
    expect(normalizeIp('::ffff:1:2')).toBe('0.1.0.2');
    for (const other of ['::cb00:7109', '64:ff9b::cb00:7109', '::ffff:0:cb00:7109']) expect(normalizeIp(other), other).toBe(other);
    expect(normalizeIp('203.0.113.9:4431')).toBe('203.0.113.9');
    expect(normalizeIp('[2001:DB8::1]:443')).toBe('2001:db8::1');
    expect(normalizeIp(' 2001:db8::1 ')).toBe('2001:db8::1');
  });
  it('every shared caller counts on the same address', () => {
    const request = from({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '192.0.2.1, 192.0.2.2' });
    for (const read of [requestIpKey, bookingIp, shopIp]) {
      vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
      expect(read(request)).toBe('203.0.113.9');
      vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', '');
      expect(read(request)).toBe('192.0.2.2');
    }
    expect(hashRequestIp(request, 's')).toBe(hashRequestIp(from({ 'x-real-ip': '203.0.113.9' }), 's'));
    expect(hashRequestIp(from({}), 's')).toBeNull();
  });
});

describe('requestIpKey', () => {
  it('switched off keeps the earlier rule: a forged X-Real-IP never changes the key', () => {
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', value);
      for (const forged of ['192.0.2.1', '192.0.2.2', 'junk'])
        expect(requestIpKey(from({ 'x-real-ip': forged, 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }))).toBe('203.0.113.9');
      expect(requestIpKey(from({ 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }), 'first')).toBe('198.51.100.1');
      for (const hop of ['last', 'first'] as const) {
        expect(requestIpKey(from({ 'x-real-ip': ' 203.0.113.9 ' }), hop)).toBe('203.0.113.9');
        expect(requestIpKey(from({ 'x-forwarded-for': '2001:db8::1' }), hop)).toBe('2001:db8::1');
        expect(requestIpKey(from({}), hop)).toBe('unknown');
      }
    }
  });
  it('switched on counts X-Real-IP, and one IPv6 /64 as one caller', () => {
    vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
    const key = (ip: string) => requestIpKey(from({ 'x-real-ip': ip, 'x-forwarded-for': '192.0.2.1' }), 'first');
    expect(key('203.0.113.9')).toBe('203.0.113.9');
    expect(key('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(key('::ffff:cb00:7109')).toBe('203.0.113.9');
    expect(key('nonsense')).toBe('unknown');
    for (const same of ['2001:db8:0:1::1', '2001:0DB8:0000:0001:ffff:1:2:3', '2001:db8:0:1:a:b:192.0.2.1'])
      expect(key(same), same).toBe('2001:db8:0:1::/64');
    expect(key('2001:db8:0:2::1')).toBe('2001:db8:0:2::/64');
    expect(key('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(key('::1')).toBe('0:0:0:0::/64');
    // The audit row keeps the full address.
    expect(requestIp(from({ 'x-real-ip': '2001:db8:0:1::1' }))).toBe('2001:db8:0:1::1');
  });
});

it('pageIpKey counts a page view like a request, from headers that can only be read', () => {
  for (const enabled of ['true', '']) {
    vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', enabled);
    for (const sent of [{ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '192.0.2.1, 192.0.2.2' }, { 'x-forwarded-for': '192.0.2.1' }, {}] as Record<string, string>[])
      expect(pageIpKey({ get: (name) => sent[name] ?? null })).toBe(requestIpKey(from(sent)));
  }
});

it('no other file reads the address headers, and nothing calls the unswitched clientIpOf left in rate-limit.ts', () => {
  const sources = readdirSync('src', { recursive: true, encoding: 'utf8' }).map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(`src/${file}`, 'utf8') }));
  const matching = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();
  expect(matching(/['"`](x-forwarded-for|x-real-ip|cf-connecting-ip)['"`]/i)).toEqual(['lib/auth/request-ip.ts', 'lib/rate-limit.ts']);
  expect(matching(/\bclientIpOf\b/)).toEqual(['lib/rate-limit.ts']);
}, 30_000); // reads every source file: slow on a busy machine

describe('currentRequestIp', () => {
  const member = { 'x-real-ip': '203.0.113.9', cookie: 'a=b; __Host-bnx_access=x.y.z' };
  it('is null outside Next (worker, scripts) without touching next/headers', async () => {
    vi.stubEnv('NEXT_RUNTIME', '');
    next.headers.mockResolvedValue(new Headers(member));
    expect(await currentRequestIp()).toBeNull();
    expect(next.headers).not.toHaveBeenCalled();
  });
  it('reads a member’s request, by cookie or access token', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    next.headers.mockResolvedValue(new Headers(member));
    expect(await currentRequestIp()).toBe('203.0.113.9');
    next.headers.mockResolvedValue(new Headers({ 'x-real-ip': '203.0.113.9', authorization: 'Bearer aa.bb.cc' }));
    expect(await currentRequestIp()).toBe('203.0.113.9');
  });
  it('is null for an API key, an anonymous request and when headers are unavailable', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    for (const headers of [{ authorization: 'Bearer wacrm_live_abc' }, { authorization: 'Bearer wacrm_live_abc', cookie: 'bnx_access=x' }, { cookie: 'bnx_csrf=1' }, {}]) {
      next.headers.mockResolvedValue(new Headers({ 'x-real-ip': '203.0.113.9', ...(headers as Record<string, string>) }));
      expect(await currentRequestIp()).toBeNull();
    }
    next.headers.mockRejectedValue(new Error('outside a request scope'));
    expect(await currentRequestIp()).toBeNull();
  });
});

it('setAuditIp stores only a valid address', async () => {
  const execute = vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1);
  for (const ip of ['203.0.113.9', 'nonsense', null, undefined]) await setAuditIp({ $executeRaw: execute } as never, ip);
  expect(execute.mock.calls.map((call) => call[1])).toEqual(['203.0.113.9', '', '', '']);
});
