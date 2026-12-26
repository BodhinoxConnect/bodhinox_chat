/**
 * What an AI phone call costs (ca3-a). Money is always whole paise, without GST. The price per minute is a row staff add
 * (voice_rate_cards), never a number in the code. The charge itself is made in SQL (settle.ts), by the same rule.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { voiceWalletEnabled } from '@/lib/voice/flag';

/** Rounded down, so never above the stated price. */
export const callPaise = (seconds: number, paisePerMinute: number): number => Math.floor((seconds * paisePerMinute) / 60);

/** The whole seconds this much money surely pays for; below 0 when there is less than nothing left. */
export const affordableSeconds = (paise: number, paisePerMinute: number): number => Math.floor((paise * 60) / paisePerMinute);

/** Paise per minute now, or null while calls are not charged: the switch is off, or staff have set no price. */
export async function walletMinutePrice(tx: TenantTransaction): Promise<number | null> {
  if (!voiceWalletEnabled()) return null;
  const [row] = await tx.$queryRaw<{ paise: bigint | null }[]>`SELECT crm_voice_minute_price(now()) AS paise`;
  return row?.paise == null ? null : Number(row.paise);
}
