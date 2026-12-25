// Hiding Instagram comments automatically (igp-e, behind INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED): a comment with a link or
// a blocked word (process-webhook.ts), or one the AI comment replies call spam (ai-comments.ts).
//
// Hide only, never delete: an auto-hide is an ordinary 'hide' row in instagram_comment_actions with source 'auto' and
// the same instagram.comment_action job, so it runs once and an unclear answer is never repeated (comment-moderation.ts).
// A comment is hidden automatically at most once (instagram_comment_actions_auto_idx), so an admin who shows it again wins.
// Each account has an hourly limit (fix-d, auto_hide_hourly_limit, 200 unless changed). A comment over it stays visible: its row
// is stored as failed with 'hourly_limit' (shown under Moderate), without a job, so Meta is not called and it is never hidden later.
// The comment text and the word it matched are never stored, returned or logged; only the reason code is. There is no
// audit row per comment, because strangers decide how many there are: the action row (90 days) is the record.
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { hasBlockedWord, hasLink } from '@/lib/moderation/text-match';
import { enqueueJobTx } from '@/lib/payments/ledger';
import { INSTAGRAM_COMMENT_ACTION_JOB } from './jobs';
import { effectiveAutoHideHourlyLimit } from './owner-limits';

export type AutoHideReason = 'link' | 'word' | 'ai_spam';

/** 'queued': hidden soon. 'capped': over the hourly limit, recorded and left visible. 'skipped': nothing was written. */
export type AutoHideOutcome = 'queued' | 'capped' | 'skipped';

/** error_code of a comment left visible because of the hourly limit. */
export const AUTO_HIDE_CAPPED_CODE = 'hourly_limit';

/**
 * The rows of instagram_comment_actions that count towards the limit: every automatic hide of the last hour, whatever became
 * of it, except those the limit itself stopped. Served by instagram_comment_actions_auto_hour_idx.
 */
export const autoHideSlotTaken = Prisma.sql`source='auto' AND error_code IS DISTINCT FROM ${AUTO_HIDE_CAPPED_CODE}
  AND created_at > now() - interval '1 hour'`;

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
 * Worker transaction: the hide row and its job, together. 'skipped', and nothing written, when the comment already has an
 * automatic row or an action on it is still queued (the webhook then treats the comment as any other); a clash never aborts the
 * caller's transaction.
 *
 * 'capped' (fix-d): the account used its hourly limit, so the row is stored as failed/'hourly_limit' with no job. The
 * advisory lock, held until the caller commits, makes the count exact under parallel workers (as publicReplyCap in
 * private-reply.ts does). The webhook takes the sender lock first and this one second; nothing takes them the other way round.
 */
export async function queueAutoHide(tx: TenantTransaction, args: {
  accountId: string; instagramAccountId: string; mediaId: string; commentId: string; reason: AutoHideReason;
}): Promise<AutoHideOutcome> {
  const { accountId, instagramAccountId, mediaId, commentId, reason } = args;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ig-auto-hide:${instagramAccountId}`}, 0))`;
  const [limit] = await tx.$queryRaw<{ cap: number; used: number }[]>`
    SELECT a.auto_hide_hourly_limit AS cap, (SELECT count(*)::int FROM instagram_comment_actions
      WHERE account_id=${accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid AND ${autoHideSlotTaken}) AS used
    FROM instagram_accounts a WHERE a.account_id=${accountId}::uuid AND a.id=${instagramAccountId}::uuid`;
  if (!limit || limit.used >= effectiveAutoHideHourlyLimit(limit.cap)) {
    // A failed row does not clash with a queued action (instagram_comment_actions_one_queued_idx), so that is checked here.
    const stored = await tx.$executeRaw`
      INSERT INTO instagram_comment_actions(account_id, instagram_account_id, media_id, comment_id, action, source, reason, status, error_code)
      SELECT ${accountId}::uuid, ${instagramAccountId}::uuid, ${mediaId}::text, ${commentId}::text, 'hide', 'auto', ${reason}::text, 'failed', ${AUTO_HIDE_CAPPED_CODE}::text
      WHERE NOT EXISTS (SELECT 1 FROM instagram_comment_actions WHERE account_id=${accountId}::uuid
        AND instagram_account_id=${instagramAccountId}::uuid AND comment_id=${commentId} AND status='queued')
      ON CONFLICT DO NOTHING`;
    return stored ? 'capped' : 'skipped';
  }
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO instagram_comment_actions(account_id, instagram_account_id, media_id, comment_id, action, source, reason)
    VALUES(${accountId}::uuid, ${instagramAccountId}::uuid, ${mediaId}, ${commentId}, 'hide', 'auto', ${reason})
    ON CONFLICT DO NOTHING RETURNING id::text AS id`;
  if (!row) return 'skipped';
  await enqueueJobTx(tx, accountId, INSTAGRAM_COMMENT_ACTION_JOB, { accountId, actionId: row.id }, commentActionJobKey(accountId, row.id));
  return 'queued';
}
