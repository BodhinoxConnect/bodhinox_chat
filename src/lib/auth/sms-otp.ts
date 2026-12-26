import { assertStagingRecipient } from '@/lib/runtime/staging-guard';
import { SmsRefusedError } from '@/lib/sms/errors';
import type { SmsProviderCode } from '@/lib/sms/types';
import { smsParts } from '@/lib/sms/parts';
import { exotel } from '@/lib/sms/providers/exotel';
import { contactIndianMobile } from '@/lib/sms/render';
import { sendAuthEmail } from './email';
import { systemSms } from './mfa-sms-config';
import { enforceAuthRateLimit } from './service';

/** Shorter than the ten seconds after which mfa.ts takes a send for dead. */
const TIMEOUT_MS = 8000;

/**
 * Sends one sign-in code by SMS from Bodhinox's own account with the approved DLT text. One request, never repeated here.
 * 'unclear': the provider may have sent it (timeout, server error, an answer that cannot be read).
 * No delivery report is asked for, and no sms_messages row is written: those belong to a workspace.
 * Logs fixed codes only: never the number, the code, the text or the key.
 */
export async function sendSmsCode(phone: string, code: string): Promise<'sent' | 'refused' | 'unclear'> {
  const failed = (outcome: 'refused' | 'unclear', reason: string, providerCode: string | null = null) => {
    console.error('[mfa] sms code not accepted', { outcome, reason, providerCode });
    return outcome;
  };
  const system = systemSms(), to = contactIndianMobile(phone);
  if (!system || !to) return failed('refused', system ? 'invalid_number' : 'not_configured');
  try {
    assertStagingRecipient('sms', to);
  } catch {
    return failed('refused', 'staging_refused');
  }
  const text = system.text.replace('{code}', () => code);
  try {
    await exotel.send(system.credentials, { to, text, unicode: smsParts(text).unicode, header: system.header, entityId: system.entityId,
      templateId: system.templateId, category: 'service_implicit', reportUrl: null, reference: null }, TIMEOUT_MS);
    return 'sent';
  } catch (error) {
    if (!(error instanceof SmsRefusedError)) return failed('unclear', 'outcome_unknown');
    // Not awaited: the person who is signing in does not wait for the owner's email.
    if (ACCOUNT_REFUSALS.has(error.code)) void alertSmsRefused(error.code);
    return failed('refused', error.code, error.providerCode);
  }
}

/** Refusals that are about Bodhinox's own account or DLT set-up: every code is refused until somebody mends it. */
const ACCOUNT_REFUSALS: ReadonlySet<string> = new Set<SmsProviderCode>(['key_invalid', 'no_balance', 'account_not_ready', 'sender_not_registered',
  'entity_not_registered', 'template_mismatch', 'dlt_blocked']);

/** One email an hour for each `action` to the platform owner. Never throws; nothing about a person or a workspace may be in it. */
async function tellOwner(action: string, subject: string, text: string, log?: () => void): Promise<void> {
  try {
    await enforceAuthRateLimit(action, 'application', 1, 3600);
  } catch {
    return;
  }
  log?.();
  try {
    // Loaded only here: the price list brings the whole billing code along.
    const { platformAdminEmails } = await import('@/lib/billing/prices');
    const to = [...platformAdminEmails()];
    if (to.length) await sendAuthEmail({ from: process.env.AUTH_EMAIL_FROM, to, subject, text });
  } catch {
    console.error('[mfa] alert about sms codes not sent');
  }
}

const alertSmsRefused = (reason: string) => tellOwner(`mfa-sms-refused-${reason}-alert`, 'Bodhinox: sign-in codes by SMS are refused',
  `The SMS provider refuses the sign-in codes that Bodhinox sends (reason: ${reason}). Until this is mended, people who use them have to sign in with a `
  + 'recovery code. Check the account behind SYSTEM_SMS_ACCOUNT_SID (key, balance, state) and the DLT header, entity and template.');

/** Tells the platform owner that the hourly limit over all workspaces is reached (`newNumbers`: the one for numbers nobody confirmed yet). */
export async function alertSmsCodeLimit(maximum: number, newNumbers: boolean): Promise<void> {
  await tellOwner(`mfa-sms-${newNumbers ? 'new-' : ''}global-alert`, 'Bodhinox: hourly limit of sign-in codes by SMS reached',
    (newNumbers ? `The limit of ${maximum} codes by SMS in one hour to numbers that nobody confirmed yet was reached. Until the hour is over nobody can set `
        + 'up codes by SMS; people who use them already still get theirs. ' : `The limit of ${maximum} sign-in codes by SMS in one hour was reached. Until the hour is over `
        + 'people who use them have to sign in with a recovery code. ')
        + 'It counts over all workspaces. If this is normal growth, raise SYSTEM_SMS_OTP_HOURLY_LIMIT on Bodhinox-Web; if not, look for unusual sign-ins first.',
    () => console.error('[mfa] hourly limit of sms codes reached', { maximum, newNumbers }));
}
