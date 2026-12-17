// Hiding Instagram comments automatically (igp-e, behind INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED): a comment with a link or
// a blocked word (process-webhook.ts), or one the AI comment replies call spam (ai-comments.ts).
//
// Hide only, never delete: an auto-hide is an ordinary 'hide' row in instagram_comment_actions with source 'auto' and
// the same instagram.comment_action job, so it runs once and an unclear answer is never repeated (comment-moderation.ts).
// A comment is hidden automatically at most once (instagram_comment_actions_auto_idx), so an admin who shows it again wins.
// The comment text and the word it matched are never stored, returned or logged; only the reason code is. There is no
// audit row per comment, because strangers decide how many there are: the action row (90 days) is the record.
import type { TenantTransaction } from '@/lib/db/tenant';
import { hasBlockedWord, hasLink } from '@/lib/moderation/text-match';
import { enqueueJobTx } from '@/lib/payments/ledger';
import { INSTAGRAM_COMMENT_ACTION_JOB } from './jobs';

export type AutoHideReason = 'link' | 'word' | 'ai_spam';

/** One account's rules for the webhook. `words` is the stored, normalised list. */
export interface AutoHideSettings { links: boolean; words: string[] }

/** Why this comment is hidden, or null. A link is checked before the words. */
export function autoHideReason(text: string, settings: AutoHideSettings): 'link' | 'word' | null {
  if (settings.links && hasLink(text)) return 'link';
  return hasBlockedWord(text, settings.words) ? 'word' : null;
}

/** The job key of an action; one shape for manual and automatic rows (settleAbandoned in comment-moderation.ts relies on it). */
export const commentActionJobKey = (accountId: string, actionId: string) => `igca:${accountId}:${actionId}`;

/**
 * Worker transaction: the hide row and its job, together. False, and nothing queued, when the comment was already hidden
 * automatically or an action on it is still queued (the webhook then treats the comment as any other); a clash never aborts the caller's transaction.
 */
export async function queueAutoHide(tx: TenantTransaction, args: {
  accountId: string; instagramAccountId: string; mediaId: string; commentId: string; reason: AutoHideReason;
}): Promise<boolean> {
  const { accountId, instagramAccountId, mediaId, commentId, reason } = args;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO instagram_comment_actions(account_id, instagram_account_id, media_id, comment_id, action, source, reason)
    VALUES(${accountId}::uuid, ${instagramAccountId}::uuid, ${mediaId}, ${commentId}, 'hide', 'auto', ${reason})
    ON CONFLICT DO NOTHING RETURNING id::text AS id`;
  if (!row) return false;
  await enqueueJobTx(tx, accountId, INSTAGRAM_COMMENT_ACTION_JOB, { accountId, actionId: row.id }, commentActionJobKey(accountId, row.id));
  return true;
}
