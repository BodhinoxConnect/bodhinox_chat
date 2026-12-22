import { describe, expect, it } from 'vitest';
import { codToPrepaidEnabled, paymentRemindersEnabled } from './nudge-flags';

describe('payment nudge switches', () => {
  it.each([
    ['COD_TO_PREPAID_ENABLED', codToPrepaidEnabled, paymentRemindersEnabled],
    ['PAYMENT_REMINDERS_ENABLED', paymentRemindersEnabled, codToPrepaidEnabled],
  ] as const)('%s is on only for exactly "true", and turns on only its own half', (name, own, other) => {
    for (const value of [undefined, '', 'false', '1', 'TRUE', ' true', 'yes']) expect(own({ [name]: value })).toBe(false);
    expect(own({ [name]: 'true' })).toBe(true);
    expect(other({ [name]: 'true' })).toBe(false);
  });
});
