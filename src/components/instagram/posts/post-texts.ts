'use client';

// The words for the fixed codes of the Instagram post routes. A code this version does not know gets a general sentence.
import { useMemo } from 'react';
import { useTranslations } from 'next-intl';

export const ERROR_CODES = [
  'invalid_request', 'forbidden', 'not_found', 'instagram_not_enabled', 'publishing_off', 'rate_limited', 'plan', 'network', 'maybe_saved',
  'caption_too_long', 'too_many_hashtags', 'too_many_mentions', 'caption_not_allowed', 'alt_text_too_long', 'alt_text_not_allowed',
  'file_count', 'file_kind', 'file_shape', 'file_unavailable', 'time_missing', 'time_invalid', 'time_past', 'time_too_far', 'zone_changed',
  'version_changed', 'not_changeable', 'not_open', 'already_published', 'check_failed',
  'account_not_found', 'account_disconnected', 'token_invalid', 'permission_missing', 'workspace_blocked',
  'unsupported_type', 'type_mismatch', 'too_large', 'size_mismatch', 'too_small', 'unreadable', 'stalled', 'limit_reached',
] as const;
export const REASON_CODES = [
  'container_error', 'container_timeout', 'meta_rejected', 'file_missing', 'limit_reached', 'outcome_unknown', 'missed_time', 'meta_unreachable',
  'publishing_off', 'workspace_blocked', 'account_not_found', 'account_disconnected', 'token_invalid', 'permission_missing',
] as const;
/** The refusals that a new connection of the account in Settings solves. */
export const RECONNECT_CODES: readonly string[] = ['account_disconnected', 'token_invalid', 'permission_missing'];

const known = (codes: readonly string[], code: string) => (codes.includes(code) ? code : 'generic');

export function usePostTexts() {
  const t = useTranslations('InstagramPosts');
  return useMemo(() => ({
    error: (code: string) => t(`errors.${known(ERROR_CODES, code)}`),
    reason: (code: string) => t(`reasons.${known(REASON_CODES, code)}`),
  }), [t]);
}
