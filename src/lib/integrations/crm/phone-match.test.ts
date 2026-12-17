import { describe, expect, it } from 'vitest';
import { samePhone } from './phone-match';

const OURS = '+919876543210';
describe('samePhone', () => {
  it.each(['+919876543210', '+91 98765 43210', '919876543210', '00919876543210', '9876543210', '09876543210', '(098765) 43210'])('accepts %s', (stored) => {
    expect(samePhone(OURS, stored)).toBe(true);
  });
  it.each(['+449876543210', '+9876543210', '8876543210', '1276543210', '76543210', '6543210', '543210', '', 'call me', null, undefined])('refuses %s', (stored) => {
    expect(samePhone(OURS, stored)).toBe(false);
  });
});
