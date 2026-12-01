import { describe, expect, it } from 'vitest';
import { safeNextPath, postLoginPath } from './callback';
describe('email callback destinations', () => {
  it('preserves an invitation through mandatory MFA enrollment', () => {
    expect(postLoginPath('invite-test', null, true)).toBe('/mfa?next=%2Fjoin%2Finvite-test');
    expect(postLoginPath(null, '/join/invite-test', true)).toBe('/mfa?next=%2Fjoin%2Finvite-test');
    expect(postLoginPath(null, '/join/invite-test')).toBe('/join/invite-test');
    expect(postLoginPath(null, 'https://evil.test')).toBe('/dashboard');
  });
  it('permits local destinations', () =>
    expect(safeNextPath('/join/invite?tab=members')).toBe(
      '/join/invite?tab=members'
    ));
  it('rejects external, protocol-relative, backslash and control-character paths', () => {
    for (const path of [
      'https://evil.test',
      '//evil.test',
      '/\\evil',
      '/a\\b',
      '/a\r\nb',
      '',
    ])
      expect(safeNextPath(path)).toBe('/dashboard');
  });
  it('accepts a workspace link through sign-in, Google and the MFA step, and still refuses open redirects', () => {
    expect(postLoginPath(null, '/w/acme')).toBe('/w/acme');
    expect(postLoginPath(null, '/w/acme-2', true)).toBe('/mfa?next=%2Fw%2Facme-2');
    expect(safeNextPath(new URLSearchParams('next=%2Fmfa%3Fnext%3D%252Fw%252Facme').get('next'))).toBe('/mfa?next=%2Fw%2Facme');
    for (const path of ['//w/acme', '/w\\acme', 'https://evil.test/w/acme', '/w/ac\nme', 'javascript:alert(1)//w/acme', '\\\\evil.test/w/acme'])
      expect(postLoginPath(null, path), path).toBe('/dashboard');
  });
});
