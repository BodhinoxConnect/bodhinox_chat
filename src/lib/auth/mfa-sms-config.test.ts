import { describe, expect, it } from 'vitest';
import { smsCodesAvailable, smsCodesEnabled, smsOtpHourlyLimit, smsOtpNewNumberHourlyLimit, smsSendConfigured, systemSms } from './mfa-sms-config';

const env = {
  MFA_SMS_CODE_ENABLED: 'true', AUTH_MFA_ENCRYPTION_KEY: 'a'.repeat(64), SYSTEM_SMS_ACCOUNT_SID: 'acme1', SYSTEM_SMS_API_KEY: 'key', SYSTEM_SMS_API_TOKEN: 'token',
  SYSTEM_SMS_REGION: 'sg', SYSTEM_SMS_SENDER: 'BODHNX', SYSTEM_SMS_DLT_ENTITY_ID: '1234567890123', SYSTEM_SMS_DLT_TEMPLATE_ID: '1107160000000012345',
  SYSTEM_SMS_OTP_TEXT: '{code} is your code.',
};
describe('codes by SMS: switch and settings (v2.3-c)', () => {
  it('is on only for exactly "true"', () => {
    expect(smsCodesEnabled(env)).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE', ' true']) expect(smsCodesEnabled({ MFA_SMS_CODE_ENABLED: value })).toBe(false);
  });
  it('sends only with every setting in order; the region is India when it is not set', () => {
    expect(smsCodesAvailable(env)).toBe(true);
    expect(systemSms({ ...env, SYSTEM_SMS_REGION: '' })?.credentials.region).toBe('in');
    for (const change of [{ SYSTEM_SMS_ACCOUNT_SID: 'a/../b' }, { SYSTEM_SMS_API_KEY: ' ' }, { SYSTEM_SMS_API_TOKEN: '' }, { SYSTEM_SMS_REGION: 'us' }, { SYSTEM_SMS_SENDER: 'BO' },
      { SYSTEM_SMS_DLT_ENTITY_ID: '12' }, { SYSTEM_SMS_DLT_TEMPLATE_ID: 'x' }, { SYSTEM_SMS_OTP_TEXT: 'no place for it' }, { SYSTEM_SMS_OTP_TEXT: '{code} {code}' },
      { SYSTEM_SMS_OTP_TEXT: '{#numeric#} {code}' }, { SYSTEM_SMS_OTP_TEXT: undefined }, { AUTH_MFA_ENCRYPTION_KEY: 'short' }])
      expect(smsSendConfigured({ ...env, ...change }), JSON.stringify(change)).toBe(false);
    // Off, but still able to send to those who use it.
    expect([smsSendConfigured({ ...env, MFA_SMS_CODE_ENABLED: '' }), smsCodesAvailable({ ...env, MFA_SMS_CODE_ENABLED: '' })]).toEqual([true, false]);
  });
  it('allows 200 an hour unless set, and a tenth on top for new numbers', () => {
    for (const [value, limit] of [[undefined, 200], ['', 200], ['0', 200], ['-5', 200], ['1e3', 200], ['50', 50]] as const)
      expect(smsOtpHourlyLimit({ SYSTEM_SMS_OTP_HOURLY_LIMIT: value }), String(value)).toBe(limit);
    expect([smsOtpNewNumberHourlyLimit({}), smsOtpNewNumberHourlyLimit({ SYSTEM_SMS_OTP_HOURLY_LIMIT: '5' }), smsOtpNewNumberHourlyLimit({ SYSTEM_SMS_OTP_HOURLY_LIMIT: '900' })]).toEqual([50, 50, 90]);
  });
});
