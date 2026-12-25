// The sentence for a refusal code of the call permission routes (v2.0-c). Pure; `t` is Calls.permission.
const REASONS = [
  'calling_off', 'contact_blocked', 'contact_opted_out', 'no_address', 'no_permission', 'already_granted', 'limit_24h', 'limit_7d',
  'window_closed', 'invalid_message', 'workspace_blocked', 'refused', 'check_failed', 'uncertain', 'disconnected',
] as const;

export type ReasonKey = `reasons.${(typeof REASONS)[number] | 'failed'}`;

/** A code we have no sentence for reads as "could not be done", never as the raw code. */
export function reasonKey(code: string | null | undefined): ReasonKey {
  return `reasons.${REASONS.find((reason) => reason === code) ?? 'failed'}`;
}
