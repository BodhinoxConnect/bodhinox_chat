import { describe, expect, it } from 'vitest';
import { otpHourlyLimit, otpNewNumberHourlyLimit, otpTemplateLanguage, whatsappCodesAvailable, whatsappCodesEnabled, whatsappSendConfigured } from './mfa-whatsapp-config';

const env = {
  MFA_WHATSAPP_CODE_ENABLED: 'true', SYSTEM_WHATSAPP_PHONE_NUMBER_ID: '106540352242922', SYSTEM_WHATSAPP_TOKEN: 'token',
  SYSTEM_WHATSAPP_OTP_TEMPLATE: 'login_code', AUTH_MFA_ENCRYPTION_KEY: 'a'.repeat(64),
};
describe('codes on WhatsApp switch and settings (v1.4-r)', () => {
  it('is on only for exactly "true"', () => {
    expect(whatsappCodesEnabled(env)).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE', ' true']) expect(whatsappCodesEnabled({ MFA_WHATSAPP_CODE_ENABLED: value })).toBe(false);
  });
  it('needs every setting and the key; sending does not depend on the switch', () => {
    expect(whatsappCodesAvailable(env)).toBe(true);
    for (const name of Object.keys(env)) expect(whatsappCodesAvailable({ ...env, [name]: undefined }), name).toBe(false);
    for (const bad of [{ SYSTEM_WHATSAPP_PHONE_NUMBER_ID: '12/34' }, { SYSTEM_WHATSAPP_TOKEN: ' ' }, { SYSTEM_WHATSAPP_OTP_TEMPLATE: 'Login Code' }, { AUTH_MFA_ENCRYPTION_KEY: 'short' }])
      expect(whatsappSendConfigured({ ...env, ...bad }), JSON.stringify(bad)).toBe(false);
    expect(whatsappSendConfigured({ ...env, MFA_WHATSAPP_CODE_ENABLED: undefined })).toBe(true);
  });
  it('has a default language and hourly cap, also for a bad cap', () => {
    expect(otpTemplateLanguage({})).toBe('en');
    expect(otpTemplateLanguage({ SYSTEM_WHATSAPP_OTP_LANGUAGE: 'en_US' })).toBe('en_US');
    expect(otpHourlyLimit({ SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT: '50' })).toBe(50);
    expect(otpNewNumberHourlyLimit({ SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT: '50' })).toBe(5);
    expect(otpNewNumberHourlyLimit({ SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT: '1' })).toBe(1);
    for (const value of [undefined, '', '0', '-5', '1.5', 'lots', '1e9']) expect(otpHourlyLimit({ SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT: value }), value).toBe(500);
  });
});
