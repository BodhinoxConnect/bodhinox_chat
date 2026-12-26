// v2.3-d: the switches of the backup engine and the few facts its screens share with the server (no node imports, the browser reads this too).
import { smsCampaignsEnabled } from '@/lib/sms/config';
import type { FallbackRule } from './rule';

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

/** Whether a WhatsApp template counts as marketing here: anything but utility, one of no known category included. */
export const countsAsMarketing = (category: string | null | undefined): boolean => (category ?? '').toUpperCase() !== 'UTILITY';

/** The most backup SMS of a campaign that names no number of its own, and the largest number it may name. */
export const FALLBACK_MAX_DEFAULT = 1000;
export const FALLBACK_MAX = 100_000;

/** The contact fields a campaign's backup can use, as in its own variables. A CSV column cannot: its values are not kept. */
export const CAMPAIGN_FIELDS = ['name', 'phone', 'email', 'company'] as const;

/** A backup as a browser sends it with its parent and reads it back. `max`: campaigns only. */
export interface SavedFallback { rule: Omit<FallbackRule, 'marketing'>; max?: number; optOutInText?: boolean }
