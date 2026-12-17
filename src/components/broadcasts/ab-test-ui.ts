// What the campaign wizard needs for an A/B test (v1.4-l). Pure, so the rules are tested without rendering; the server
// checks all of them again (lib/broadcasts/create-campaign checkVersionB).
import type { AbHoldoutChoice } from '@/lib/broadcast-create';
import { AB_MIN_RECIPIENTS } from '@/lib/broadcasts/ab-test-flag';
import type { MessageTemplate } from '@/types';

type Picked = Pick<MessageTemplate, 'status' | 'category'> & { waba_id?: string | null };
export type VersionBRefusal = 'pending' | 'category' | 'account';

/** Why template `b` cannot be tested against `a`, or null when it can. */
export function versionBRefusal(a: Picked, b: Picked): VersionBRefusal | null {
  if (b.status === 'PENDING' || a.status === 'PENDING') return 'pending';
  if (String(a.category ?? '').toUpperCase() !== String(b.category ?? '').toUpperCase()) return 'category';
  if (a.waba_id && b.waba_id && a.waba_id !== b.waba_id) return 'account';
  return null;
}

/** The WhatsApp wizard's steps; a test adds version B's template and values before the last one. */
export function whatsappSteps(abTest: boolean) {
  return abTest
    ? (['template', 'audience', 'personalize', 'templateB', 'personalizeB', 'send'] as const)
    : (['template', 'audience', 'personalize', 'send'] as const);
}

/** What the sender can pick for a hold-out (v1.4-m); the server takes any 10 to 50% and 1 to 72 hours. */
export const HOLDOUT_PERCENTS = [10, 20, 30, 40, 50] as const;
export const HOLDOUT_HOURS = [1, 2, 4, 8, 12, 24, 48] as const;
export const DEFAULT_HOLDOUT: AbHoldoutChoice = { percent: 20, metric: 'read', waitHours: 4 };

/** About how many people get A, get B and are held back, by the rule creation uses (the share rounds down). */
export function holdoutSplit(people: number, percent: number): { a: number; b: number; held: number; tooFew: boolean } {
  const held = Math.floor((people * percent) / 100);
  const b = Math.floor((people - held) / 2);
  return { a: people - held - b, b, held, tooFew: b < AB_MIN_RECIPIENTS };
}

/** The winner can be picked by clicks only when both templates have the tracked button; otherwise by reads. */
export function usableHoldout(holdout: AbHoldoutChoice | null, clicksTracked: boolean): AbHoldoutChoice | null {
  return holdout?.metric === 'click' && !clicksTracked ? { ...holdout, metric: 'read' } : holdout;
}
