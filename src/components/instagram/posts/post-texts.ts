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
  'first_comment_too_long', 'first_comment_not_allowed', 'auto_dm_not_allowed', 'automation_not_found', 'automation_not_waiting', 'automation_other_account', 'automation_taken',
] as const;
export const REASON_CODES = [
  'container_error', 'container_timeout', 'meta_rejected', 'file_missing', 'limit_reached', 'outcome_unknown', 'missed_time', 'meta_unreachable',
  'publishing_off', 'workspace_blocked', 'account_not_found', 'account_disconnected', 'token_invalid', 'permission_missing',
] as const;
/** Why a first comment was not posted: the server's code and its text under `firstComment.reasons`. */
export const COMMENT_REASONS: Record<string, string> = {
  publishing_off: 'off', workspace_blocked: 'blocked', account_not_found: 'notConnected', account_disconnected: 'notConnected', token_invalid: 'reconnect',
  permission_missing: 'permission', rate_limited: 'limit', limit_reached: 'limit', meta_rejected: 'refused', not_posted: 'checked', post_unknown: 'unknownPost', not_sent: 'notSent',
};
/** The refusals that a new connection of the account in Settings solves. */
export const RECONNECT_CODES: readonly string[] = ['account_disconnected', 'token_invalid', 'permission_missing'];

const known = (codes: readonly string[], code: string) => (codes.includes(code) ? code : 'generic');

export function usePostTexts() {
  const t = useTranslations('InstagramPosts');
  return useMemo(() => ({
    error: (code: string) => t(`errors.${known(ERROR_CODES, code)}`),
    reason: (code: string) => t(`reasons.${known(REASON_CODES, code)}`),
    commentReason: (code: string) => t(`firstComment.reasons.${Object.hasOwn(COMMENT_REASONS, code) ? COMMENT_REASONS[code] : 'generic'}`),
  }), [t]);
}
