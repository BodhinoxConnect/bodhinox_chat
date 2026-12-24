/**
 * v1.4-r: sign-in codes on WhatsApp, from a number Bodhinox owns (SYSTEM_WHATSAPP_*), never from a workspace's number.
 * No server-only imports: the settings screen reads the build-time mirror.
 */
type Env = Record<string, string | undefined>;

/** Exactly `true`. Off: nobody can choose codes on WhatsApp and no login phone can be set. */
export function whatsappCodesEnabled(env: Env = process.env): boolean {
  return env.MFA_WHATSAPP_CODE_ENABLED === 'true';
}
/** Build-time mirror for the browser; the routes still answer 404 unless the server switch is on. */
export function whatsappCodesUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_MFA_WHATSAPP_CODE_ENABLED === 'true';
}
/** Whether a code can be sent at all. People who already use WhatsApp codes keep getting them with the switch off. */
export function whatsappSendConfigured(env: Env = process.env): boolean {
  return /^\d+$/.test(env.SYSTEM_WHATSAPP_PHONE_NUMBER_ID ?? '')
    && !!env.SYSTEM_WHATSAPP_TOKEN?.trim()
    && /^[a-z0-9_]{1,512}$/.test(env.SYSTEM_WHATSAPP_OTP_TEMPLATE ?? '')
    && /^[a-f0-9]{64}$/i.test(env.AUTH_MFA_ENCRYPTION_KEY ?? '');
}
export function whatsappCodesAvailable(env: Env = process.env): boolean {
  return whatsappCodesEnabled(env) && whatsappSendConfigured(env);
}
/** The language the AUTHENTICATION template was approved in. */
export function otpTemplateLanguage(env: Env = process.env): string {
  return env.SYSTEM_WHATSAPP_OTP_LANGUAGE?.trim() || 'en';
}
/** Codes sent in one hour over all workspaces: Bodhinox pays for each. */
export function otpHourlyLimit(env: Env = process.env): number {
  const value = env.SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT?.trim() ?? '';
  return /^[1-9]\d{0,6}$/.test(value) ? Number(value) : 500;
}
/** On top of that, a tenth for numbers nobody confirmed yet, so setting up can never use up the sign-ins' limit. */
export function otpNewNumberHourlyLimit(env: Env = process.env): number {
  return Math.ceil(otpHourlyLimit(env) / 10);
}
