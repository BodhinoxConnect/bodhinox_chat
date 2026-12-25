import { describe, expect, it } from 'vitest';
import { codToPrepaidEnabled, instagramPaymentRemindersEnabled, paymentRemindersEnabled } from './nudge-flags';

describe('payment nudge switches', () => {
  it.each([
    ['COD_TO_PREPAID_ENABLED', codToPrepaidEnabled, paymentRemindersEnabled],
    ['PAYMENT_REMINDERS_ENABLED', paymentRemindersEnabled, codToPrepaidEnabled],
  ] as const)('%s is on only for exactly "true", and turns on only its own half', (name, own, other) => {
    for (const value of [undefined, '', 'false', '1', 'TRUE', ' true', 'yes']) expect(own({ [name]: value })).toBe(false);
    expect(own({ [name]: 'true' })).toBe(true);
    expect(other({ [name]: 'true' })).toBe(false);
  });
  it('INSTAGRAM_PAYMENT_REMINDERS_ENABLED also needs the reminders and Instagram on (backlog 352)', () => {
    const env = { INSTAGRAM_PAYMENT_REMINDERS_ENABLED: 'true', PAYMENT_REMINDERS_ENABLED: 'true', INSTAGRAM_ENABLED: 'true' };
    expect(instagramPaymentRemindersEnabled(env)).toBe(true);
    for (const name of Object.keys(env)) for (const value of [undefined, '', '1', 'TRUE']) expect(instagramPaymentRemindersEnabled({ ...env, [name]: value })).toBe(false);
  });
});
