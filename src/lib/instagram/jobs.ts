// Instagram job dispatch (Phase 11). handlers.ts calls these; each module's
// handler returns early while Instagram is off (instagramConfig() === null), so
// a job queued while it was on never calls Instagram after it is turned off.

import type { TenantTransaction } from '@/lib/db/tenant';

export const INSTAGRAM_WEBHOOK_JOB = 'instagram.webhook';
export const INSTAGRAM_TOKEN_SWEEP_JOB = 'instagram.token_sweep';
export const INSTAGRAM_PROFILE_FETCH_JOB = 'instagram.profile_fetch';
export const INSTAGRAM_PRIVATE_REPLY_JOB = 'instagram.private_reply';
export const INSTAGRAM_RESUBSCRIBE_JOB = 'instagram.resubscribe';
export const INSTAGRAM_AI_COMMENTS_JOB = 'instagram.ai_comments';
/** Phase 2 parity: pause automated replies after a person replies from the Instagram app (echo-pause.ts). */
export const INSTAGRAM_ECHO_PAUSE_JOB = 'instagram.echo_pause';
/** igp-d: one comment moderation action an admin asked for (comment-moderation.ts). */
export const INSTAGRAM_COMMENT_ACTION_JOB = 'instagram.comment_action';
/** v2.4-a: one "run on recent comments" an admin started (comment-catchup.ts). */
export const INSTAGRAM_COMMENT_CATCHUP_JOB = 'instagram.comment_catchup';
/** v2.4-h: the daily read-only account insights sync (account-insights.ts). */
export const INSTAGRAM_INSIGHTS_SYNC_JOB = 'instagram.insights_sync';
/** v2.4-d: bind waiting caption-code comment triggers to their new post (caption-codes.ts). */
export const INSTAGRAM_CAPTION_CODE_POLL_JOB = 'instagram.caption_code_poll';
/** Backlog 270: give the account's new posts to the automations waiting in line (next-posts.ts). */
export const INSTAGRAM_NEXT_POST_POLL_JOB = 'instagram.next_post_poll';
/** v3.3-d: the posts of one workspace that are ready for their next step, and one step of one post (scheduled-posts.ts). */
export const INSTAGRAM_POSTS_DUE_JOB = 'instagram.posts_due';
export const INSTAGRAM_POST_STEP_JOB = 'instagram.post_step';
/** v3.3-e: the first comment under a post that was just published (first-comment.ts). */
export const INSTAGRAM_FIRST_COMMENT_JOB = 'instagram.first_comment';
/** An unsend notice that came before its message, tried again (message-unsend.ts). */
export const INSTAGRAM_MESSAGE_UNSEND_RETRY_JOB = 'instagram.message_unsend_retry';

/** Pre-scope: one verified webhook delivery; each entry is resolved to its workspace by entry[].id. */
export async function handleInstagramWebhookJob(payload: Record<string, unknown>, assertLease: () => void = () => {}): Promise<void> {
  await (await import('./process-webhook')).processInstagramWebhookJob(payload, assertLease);
}

/** Tenant-scoped instagram.* jobs. */
export async function handleInstagramJob(accountId: string, type: string, payload: Record<string, unknown>,
  attempt?: { attempts: number; maxAttempts: number }): Promise<void> {
  if (payload.accountId !== undefined && payload.accountId !== accountId) throw new Error('Instagram job tenant mismatch');
  switch (type) {
    case INSTAGRAM_TOKEN_SWEEP_JOB:
      return (await import('./token-sweep')).runTokenSweep(accountId);
    case INSTAGRAM_PROFILE_FETCH_JOB:
      return (await import('./profile')).handleProfileFetchJob(accountId, payload);
    case INSTAGRAM_PRIVATE_REPLY_JOB:
      return (await import('./private-reply')).handlePrivateReplyJob(accountId, payload, attempt);
    case INSTAGRAM_RESUBSCRIBE_JOB:
      return void (await (await import('./resubscribe')).runResubscribe(accountId, payload));
    case INSTAGRAM_ECHO_PAUSE_JOB:
      await (await import('./echo-pause')).runEchoPauseCheck(accountId, payload);
      return;
    case INSTAGRAM_AI_COMMENTS_JOB:
      await (await import('./ai-comments')).runAiCommentJob(accountId);
      return;
    case INSTAGRAM_COMMENT_ACTION_JOB:
      return (await import('./comment-moderation')).handleCommentActionJob(accountId, payload);
    case INSTAGRAM_COMMENT_CATCHUP_JOB:
      return (await import('./comment-catchup')).handleCommentCatchupJob(accountId, payload);
    case INSTAGRAM_INSIGHTS_SYNC_JOB:
      await (await import('./account-insights')).runInsightsSync(accountId);
      return;
    case INSTAGRAM_CAPTION_CODE_POLL_JOB:
      await (await import('./caption-codes')).runCaptionCodePoll(accountId);
      return;
    case INSTAGRAM_NEXT_POST_POLL_JOB:
      await (await import('./next-posts')).assignNextPosts(accountId);
      return;
    case INSTAGRAM_MESSAGE_UNSEND_RETRY_JOB:
      return (await import('./message-unsend')).handleUnsendRetryJob(accountId, payload, !!attempt && attempt.attempts >= attempt.maxAttempts);
    case INSTAGRAM_POSTS_DUE_JOB:
      return void (await (await import('./scheduled-posts')).runPostsDue(accountId));
    case INSTAGRAM_POST_STEP_JOB:
      return (await import('./scheduled-posts')).runPostStep(accountId, payload);
    case INSTAGRAM_FIRST_COMMENT_JOB:
      return (await import('./first-comment')).runFirstComment(accountId, payload);
    default:
      throw new Error('Unknown Instagram job');
  }
}

/** needs-review/review.ts, "it was sent": the admin role may not write the post, so this job settles it from the send record. */
export async function queueReviewedPostTx(tx: TenantTransaction, accountId: string, postId: string, intentId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${INSTAGRAM_POST_STEP_JOB},${accountId}::uuid,${JSON.stringify({ postId })}::jsonb,${`ig-post-reviewed:${intentId}`},5)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * v3.3-e: one job per post, stored with the post's id. `reviewed`: the send record an admin settled in the review list; the job then
 * only stores that answer on the post, as the key of its send is taken for good.
 */
export async function queueFirstCommentTx(tx: TenantTransaction, accountId: string, postId: string, reviewed?: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${INSTAGRAM_FIRST_COMMENT_JOB},${accountId}::uuid,${JSON.stringify({ postId })}::jsonb,${reviewed ? `ig-first-comment-reviewed:${reviewed}` : `ig-first-comment:${postId}`},5)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}
