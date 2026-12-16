// What the add-ons card shows for a pack or an add-on (pure, so it is unit-tested).

import { isRecurringAddon, type AddonKind } from '@/lib/billing/entitlements-catalogue';
import type { BillingInterval } from '@/lib/billing/provider';

/** A pack's key in the card: AI credit packs come in several sizes of one kind. */
export const packId = (pack: { kind: AddonKind; quantity: number }): string => `${pack.kind}:${pack.quantity}`;

/** Settings.addOns key for a pack's price line: per billing period for recurring packs, per pack for AI credit packs. */
export function priceKey(pack: { recurring: boolean }, interval: BillingInterval): 'perPack' | 'perMonth' | 'perQuarter' | 'perYear' {
  if (!pack.recurring) return 'perPack';
  return interval === 'quarter' ? 'perQuarter' : interval === 'year' ? 'perYear' : 'perMonth';
}

interface AddonState { kind: AddonKind; status: string; renews: boolean; endsAt: string | null }

/** "Renews on" or "Ends on" its end date, for an active add-on whose period has not ended; otherwise null. */
export function addonTerm(a: AddonState, now: number = Date.now()): { term: 'renewsOn' | 'endsOn'; date: string } | null {
  if (a.status !== 'active' || !a.endsAt || Date.parse(a.endsAt) <= now) return null;
  return { term: a.renews ? 'renewsOn' : 'endsOn', date: a.endsAt };
}

/**
 * What cancelling does: a renewing add-on ends with its period ('period_end'), an AI credit
 * pack stops now ('now'); null when there is nothing to cancel (not active, ended, or already ending).
 */
export function cancelMode(a: AddonState, now: number = Date.now()): 'period_end' | 'now' | null {
  if (!addonTerm(a, now)) return null;
  if (!isRecurringAddon(a.kind)) return 'now';
  return a.renews ? 'period_end' : null;
}
