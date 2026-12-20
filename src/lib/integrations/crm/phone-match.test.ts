import { describe, expect, it } from 'vitest';
import { phoneMatch, samePhone } from './phone-match';

const OURS = '+919876543210';
describe('phoneMatch', () => {
  it.each(['+919876543210', '+91 98765 43210', '919876543210', '00919876543210'])('is sure of %s, written with its country code', (stored) => {
    expect(phoneMatch(OURS, stored)).toBe('same');
    expect(samePhone(OURS, stored)).toBe(true);
  });
  it.each(['9876543210', '09876543210', '(098765) 43210'])('is not sure of %s: it may be in another country', (stored) => {
    expect(phoneMatch(OURS, stored)).toBe('possible');
    expect(samePhone(OURS, stored)).toBe(false);
  });
  it('is not sure of our own digits without a + when they can be a national number elsewhere', () => {
    expect(phoneMatch('+6591234567', '6591234567')).toBe('possible');
    expect(phoneMatch('+6591234567', '+65 9123 4567')).toBe('same');
  });
  it.each(['+449876543210', '+9876543210', '00449876543210', '8876543210', '1276543210', '76543210', '6543210', '543210', '', 'call me', null, undefined])('refuses %s', (stored) => {
    expect(phoneMatch(OURS, stored)).toBeNull();
    expect(samePhone(OURS, stored)).toBe(false);
  });
});
