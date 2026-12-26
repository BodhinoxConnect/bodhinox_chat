import { expect, it } from 'vitest';
import { maskEmail } from './handoff';

it('maskEmail keeps the first character and the domain only', () => {
  expect(maskEmail('asha.rao@example.com')).toBe('a***@example.com');
  expect(maskEmail('a@example.com')).toBe('a***@example.com');
  expect(maskEmail('"odd@name"@example.com')).toBe('"***@example.com');
  for (const value of ['', 'nothing', '@example.com']) expect(maskEmail(value)).toBe('***');
});
