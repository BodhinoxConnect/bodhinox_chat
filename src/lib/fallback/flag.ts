// v2.3-d: the switches of the backup engine (no node imports, the browser reads this too).
import { smsCampaignsEnabled } from '@/lib/sms/config';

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
