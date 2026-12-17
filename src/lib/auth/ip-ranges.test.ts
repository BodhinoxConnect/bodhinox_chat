import { describe, expect, it } from 'vitest';
import { parseRange, rangeMatcher, suggestedRange } from './ip-ranges';

describe('address ranges (v1.4-s)', () => {
  it.each([
    ['203.0.113.5', '203.0.113.5/32'], [' 203.0.113.0/24 ', '203.0.113.0/24'], ['10.0.0.0/8', '10.0.0.0/8'],
    ['2001:DB8::1', '2001:db8::1/128'], ['2001:db8::/32', '2001:db8::/32'], ['::ffff:203.0.113.5', '203.0.113.5/32'],
  ])('reads %s', (raw, range) => expect(parseRange(raw)).toBe(range));
  it.each(['', 'office', '0.0.0.0/0', '10.0.0.0/7', '203.0.113.0/33', '::/0', '2001::/31', '2001:db8::/129', '203.0.113.5:443', '[2001:db8::1]',
    '[2001:db8::1]:443', 'fe80::1%eth0', '010.0.0.1', '1.2.3.4/24/24', '1.2.3.4/', '1.2.3.4/-1', '1.2.3.4/2 4', '::ffff:0:0/96', '1.2.3'])(
    'refuses %s', (raw) => expect(parseRange(raw)).toBeNull());

  it('matches a range to its edges, also written with host bits set', () => {
    for (const range of ['203.0.113.0/24', '203.0.113.5/24']) {
      const allows = rangeMatcher([range]);
      for (const ip of ['203.0.113.0', '203.0.113.255', '::ffff:203.0.113.9']) expect(allows(ip), ip).toBe(true);
      for (const ip of ['203.0.112.255', '203.0.114.0', '2001:db8::1']) expect(allows(ip), ip).toBe(false);
    }
    const v6 = rangeMatcher(['2001:db8:1:2::/64', '198.51.100.7/32']);
    for (const ip of ['2001:db8:1:2::', '2001:db8:1:2:ffff:ffff:ffff:ffff', '198.51.100.7']) expect(v6(ip), ip).toBe(true);
    for (const ip of ['2001:db8:1:3::', '2001:db8:1:1:ffff::', '198.51.100.8']) expect(v6(ip), ip).toBe(false);
  });
  it('an IPv6 range never lets an IPv4 caller in', () => {
    const allows = rangeMatcher(['::/32']);
    expect(allows('::1')).toBe(true);
    expect(allows('203.0.113.9')).toBe(false);
    expect(allows('::ffff:203.0.113.9')).toBe(false);
  });
  it('an unknown address, an empty list and an unreadable range match nothing', () => {
    expect(rangeMatcher(['203.0.113.0/24'])(null)).toBe(false);
    expect(rangeMatcher(['203.0.113.0/24'])('nonsense')).toBe(false);
    expect(rangeMatcher([])('203.0.113.9')).toBe(false);
    expect(rangeMatcher(['nonsense', '0.0.0.0/0', null as unknown as string])('203.0.113.9')).toBe(false);
  });
  it('suggests the address, or the /64 of an IPv6 one, and both are valid entries that hold the caller', () => {
    expect(suggestedRange('203.0.113.9')).toBe('203.0.113.9/32');
    expect(suggestedRange('2001:db8:1:2:aaaa::9')).toBe('2001:db8:1:2::/64');
    for (const ip of ['203.0.113.9', '2001:db8:1:2:aaaa::9', '2001:db8::9']) expect(rangeMatcher([suggestedRange(ip)])(ip), ip).toBe(true);
  });
});
