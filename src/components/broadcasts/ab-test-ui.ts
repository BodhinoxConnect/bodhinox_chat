// What the campaign wizard needs for an A/B test (v1.4-l). Pure, so the rules are tested without rendering; the server
// checks all of them again (lib/broadcasts/create-campaign checkVersionB).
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
