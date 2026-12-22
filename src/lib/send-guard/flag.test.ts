import { expect, it } from 'vitest';
import { sendGuardEnabled } from './flag';

it('is on only for exactly true', () => {
  expect(sendGuardEnabled({ SEND_GUARD_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', '1', ' true']) expect(sendGuardEnabled({ SEND_GUARD_ENABLED: value })).toBe(false);
});
