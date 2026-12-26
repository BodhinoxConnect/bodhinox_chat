/**
 * v2.3-c: sign-in codes by SMS, from Bodhinox's own provider account (SYSTEM_SMS_*), never through a workspace's SMS connection.
 * No server-only imports: the settings screen reads the build-time mirror.
 */
import type { SmsCredentials, SmsRegion } from '@/lib/sms/types';

type Env = Record<string, string | undefined>;

/** Exactly `true`. Off: nobody can choose codes by SMS. People who already use them keep getting them. */
export function smsCodesEnabled(env: Env = process.env): boolean {
  return env.MFA_SMS_CODE_ENABLED === 'true';
}
/** Build-time mirror for the browser; the routes still answer 404 unless the server switch is on. */
export function smsCodesUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_MFA_SMS_CODE_ENABLED === 'true';
}

export interface SystemSms { credentials: SmsCredentials; header: string; entityId: string; templateId: string; /** The text as approved on the DLT portal, with {code} once. */ text: string }
/** The system's own SMS account and template, or null while a setting is missing or malformed. */
export function systemSms(env: Env = process.env): SystemSms | null {
  const value = (name: string) => env[`SYSTEM_SMS_${name}`]?.trim() ?? '';
  const credentials = { accountSid: value('ACCOUNT_SID'), apiKey: value('API_KEY'), apiToken: value('API_TOKEN'), region: (value('REGION') || 'in') as SmsRegion };
  const header = value('SENDER'), entityId = value('DLT_ENTITY_ID'), templateId = value('DLT_TEMPLATE_ID'), text = value('OTP_TEXT');
  const valid = /^[A-Za-z0-9_-]{2,64}$/.test(credentials.accountSid) && !!credentials.apiKey && !!credentials.apiToken && ['in', 'sg'].includes(credentials.region)
    && /^[A-Za-z0-9]{3,11}$/.test(header) && /^\d{10,25}$/.test(entityId) && /^\d{10,25}$/.test(templateId)
    && text.split('{code}').length === 2 && !/\{#|#\}/.test(text);
  return valid ? { credentials, header, entityId, templateId, text } : null;
}
/** Whether a code can be sent at all. */
export function smsSendConfigured(env: Env = process.env): boolean {
  return !!systemSms(env) && /^[a-f0-9]{64}$/i.test(env.AUTH_MFA_ENCRYPTION_KEY ?? '');
}
export function smsCodesAvailable(env: Env = process.env): boolean {
  return smsCodesEnabled(env) && smsSendConfigured(env);
}
/** Codes sent in one hour over all workspaces: Bodhinox pays for each. */
export function smsOtpHourlyLimit(env: Env = process.env): number {
  const value = env.SYSTEM_SMS_OTP_HOURLY_LIMIT?.trim() ?? '';
  return /^[1-9]\d{0,6}$/.test(value) ? Number(value) : 200;
}
/** On top of that, a tenth for numbers nobody confirmed yet, so setting up can never use up the sign-ins' limit. At least 50, more than two
 * workspaces may use in a day, so a few people cannot stop setting up for everyone. */
export function smsOtpNewNumberHourlyLimit(env: Env = process.env): number {
  return Math.max(50, Math.ceil(smsOtpHourlyLimit(env) / 10));
}
