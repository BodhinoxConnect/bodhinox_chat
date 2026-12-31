/**
 * Incoming webhook links (v1.2-d): the switch and the fixed limits. Default off: the public URL and every
 * /api/account/incoming-hooks route answer 404, the proxy keeps its normal path and Settings shows nothing new.
 * No server-only imports here: the proxy and the browser read this file.
 */

/** Server switch: INCOMING_HOOKS_ENABLED is exactly 'true' (web and worker). */
export function incomingHooksEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INCOMING_HOOKS_ENABLED === 'true';
}

/** Browser switch: the build variable NEXT_PUBLIC_INCOMING_HOOKS_ENABLED, inlined at build time. */
export function incomingHooksUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_INCOMING_HOOKS_ENABLED === 'true';
}

export const HOOK_JOB = 'hooks.incoming';
export const MAX_BODY_BYTES = 65_536;
export const MAX_SAMPLE_CHARS = 16_384;
export const MAX_HOOKS = 20;
export const DEFAULT_HOURLY_CAP = 500;
export const MAX_HOURLY_CAP = 5_000;
export const RECEIPTS_PAGE_SIZE = 25;
export const TOKEN_RE = /^bhk_[A-Za-z0-9_-]{43}$/;
export const HOOK_LIMIT_PER_MINUTE = { limit: 300, windowMs: 60_000 } as const;
export const HOOK_LIMIT_PER_IP = { limit: 600, windowMs: 60_000 } as const;
export const HOUR_MS = 3_600_000;

export const HOOK_ACTIONS = ['save_contact', 'send_template', 'start_flow'] as const;
export type HookAction = (typeof HOOK_ACTIONS)[number];

export const HOOK_STATUSES = ['received', 'done', 'skipped', 'failed', 'needs_review'] as const;
export type HookStatus = (typeof HOOK_STATUSES)[number];

/** Reasons stored on a receipt (translated under IncomingHooks.reasons). 'fields_skipped' goes with status 'done'. */
export const HOOK_REASONS = [
  'no_phone', 'invalid_phone', 'contact_limit', 'contact_blocked', 'contact_opted_out', 'marketing_off', 'no_marketing_consent',
  'template_not_found', 'template_refused', 'number_unavailable', 'bot_paused', 'flow_unavailable', 'flow_busy', 'flow_entry_limit',
  'provider_rejected', 'outcome_unknown', 'hook_disabled', 'plan_locked', 'switched_off', 'workspace_suspended',
  'values_expired', 'internal_error', 'fields_skipped',
] as const;
export type HookReason = (typeof HOOK_REASONS)[number];
