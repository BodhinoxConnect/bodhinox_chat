// v2.3-d: the switches of the backup engine and the few facts its screens share with the server (no node imports, the browser reads this too).
import { smsCampaignsEnabled } from '@/lib/sms/config';
import type { FallbackEmailStep, FallbackRule, FallbackSmsStep, FallbackSteps } from './rule';

/**
 * SEND_FALLBACK_ENABLED (web and worker), exactly 'true'. Needs SMS_ENABLED and SMS_CAMPAIGNS_ENABLED: a backup is an SMS of a campaign, a flow or a
 * store message, so the emergency stop for those stops it too. Off: no rule can be saved, nothing is armed or started, and a backup that waits
 * ends as 'switched_off' when its job comes. Reports about SMS that went out are still taken.
 */
export function sendFallbackEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return smsCampaignsEnabled(env) && env.SEND_FALLBACK_ENABLED === 'true';
}

/** The screens: NEXT_PUBLIC_SEND_FALLBACK_ENABLED, inlined at build time. */
export function sendFallbackUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_SEND_FALLBACK_ENABLED === 'true';
}

/**
 * SEND_FALLBACK_EMAIL_ENABLED (web and worker), exactly 'true' (v2.3-e): the email after a backup SMS that certainly failed, or instead of one. Needs
 * SEND_FALLBACK_ENABLED and a mail server. Off: no email part can be saved, a stored one stays as it is, and an email that waits ends as 'switched_off'.
 */
export function sendFallbackEmailEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return sendFallbackEnabled(env) && env.SEND_FALLBACK_EMAIL_ENABLED === 'true' && !!env.SMTP_URL && !!env.AUTH_EMAIL_FROM;
}

/** The screens: NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED, inlined at build time. */
export function sendFallbackEmailUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED === 'true';
}

type HasSteps = { steps: readonly (FallbackSmsStep | FallbackEmailStep)[] } | null | undefined;
export const smsStepOf = (rule: HasSteps): FallbackSmsStep | undefined => rule?.steps.find((s): s is FallbackSmsStep => s.channel === 'sms');
export const emailStepOf = (rule: HasSteps): FallbackEmailStep | undefined => rule?.steps.find((s): s is FallbackEmailStep => s.channel === 'email');
/** The order is fixed: SMS, then email. Null when there is neither. */
export const fallbackSteps = (sms: FallbackSmsStep | undefined, email: FallbackEmailStep | undefined): FallbackSteps | null =>
  (sms ? (email ? [sms, email] : [sms]) : email ? [email] : null);

export const FALLBACK_EMAIL_LIMITS = { subject: 150, text: 2000 } as const;
/** Every reason_code of an email step that was not sent, besides the reasons of a backup that stopped (FallbackStop). */
export const FALLBACK_EMAIL_REASONS = ['no_email', 'no_consent', 'unsubscribed', 'opted_out', 'contact_blocked', 'workspace_paused', 'email_not_connected', 'sender_details_required',
  'missing_value', 'contact_details_in_value', 'sms_sent', 'send_failed', 'staging_refused', 'outcome_unknown', 'internal_error'] as const;
export type FallbackEmailReason = (typeof FALLBACK_EMAIL_REASONS)[number];

/** Whether a WhatsApp template counts as marketing here: anything but utility, one of no known category included. */
export const countsAsMarketing = (category: string | null | undefined): boolean => (category ?? '').toUpperCase() !== 'UTILITY';

/** The most backup SMS of a campaign that names no number of its own, and the largest number it may name. */
export const FALLBACK_MAX_DEFAULT = 1000;
export const FALLBACK_MAX = 100_000;

/** The contact fields a campaign's backup can use, as in its own variables. A CSV column cannot: its values are not kept. */
export const CAMPAIGN_FIELDS = ['name', 'phone', 'email', 'company'] as const;

/** A backup as a browser sends it with its parent and reads it back. `max`: campaigns only. */
export interface SavedFallback { rule: Omit<FallbackRule, 'marketing'>; max?: number; optOutInText?: boolean }
