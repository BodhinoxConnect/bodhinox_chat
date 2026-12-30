// v3.3-e: the first comment, a text our own account posts under a post made here, once, right after it is published. Worker only.
//
//   queued     in the transaction that stores the post's id (scheduled-posts.ts): 'none' -> 'waiting', one job per post.
//   posted     exactly one call, inside dispatchOnce('ig-first-comment:<post id>'). The key never changes, so nothing can post it twice.
//   unclear    a lost answer, an error of Meta itself or a worker that died: 'unknown'. It is in the review list and is never sent again;
//              an admin's answer there is stored on the post by the same job, which then finds the key taken.
//   not sent   the job's attempts were used up before anything was sent (the database was away): posts.ts shows it as failed from then on.
//              Send records are kept 30 days and failed jobs longer, so a job run again after more than a day posts nothing.
// Its result never changes the post or the auto DM. A workspace that may not post any more (the switch, the list, suspended) gets none.
// The text and the token are never logged.
import { requireFeature, PlanLimitError } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { asWorker, readToken } from './connection';
import { commentOnMedia, isMetaThrottle, onConnection } from './graph';
import { publishBlock } from './publish-access';
import { verdict } from './scheduled-posts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const firstCommentKey = (postId: string) => `ig-first-comment:${postId}`;

interface Row { late: boolean; media_id: string; first_comment: string; status: string; instagram_account_id: string; connection_kind: string | null; access_token_enc: string | null }
type Result = { status: 'posted'; commentId: string | null } | { status: 'failed' | 'unknown'; reason: string };

/** Stores what became of it. A late answer may still correct 'unknown'; nothing changes a known one. */
const store = (accountId: string, postId: string, result: Result) => asWorker(accountId, async (tx) => {
  const id = result.status === 'posted' && result.commentId && /^\d{1,32}$/.test(result.commentId) ? result.commentId : null;
  const stored = await tx.$executeRaw`UPDATE instagram_scheduled_posts SET first_comment_status=${result.status}, first_comment_id=${id},
      first_comment_reason=${result.status === 'posted' ? null : result.reason}
    WHERE account_id=${accountId}::uuid AND id=${postId}::uuid
      AND (first_comment_status='waiting' OR (first_comment_status='unknown' AND ${result.status}<>'unknown'))`;
  if (stored) console.info('[instagram] first comment', { accountId, postId, status: result.status });
});

/** What the send record says, or null when nothing was ever sent. */
async function recorded(tx: TenantTransaction, accountId: string, postId: string): Promise<Result | null> {
  const [intent] = await tx.$queryRaw<{ status: string; result: { commentId?: string } | null; reviewed: boolean }[]>`
    SELECT status, result, COALESCE(last_error LIKE '%after review', false) AS reviewed FROM outbound_intents
    WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${firstCommentKey(postId)}`}`;
  if (!intent) return null;
  if (intent.status === 'accepted') return { status: 'posted', commentId: intent.result?.commentId ?? null };
  if (intent.status === 'failed') return { status: 'failed', reason: intent.reviewed ? 'not_posted' : 'meta_rejected' };
  // 'unknown', or 'dispatching': a call whose worker died, or one that is running now and will store its own answer.
  return { status: 'unknown', reason: 'outcome_unknown' };
}

/** Why no comment may be posted now (null: it may). */
async function commentBlock(tx: TenantTransaction, accountId: string, row: Row): Promise<string | null> {
  const block = await publishBlock(tx, accountId, row.instagram_account_id, 'comments');
  if (block) return block;
  try {
    await requireFeature(tx, accountId, 'instagram');
  } catch (error) {
    if (error instanceof PlanLimitError) return 'workspace_blocked';
    throw error;
  }
  return readToken(row) ? null : 'token_invalid';
}

/** instagram.first_comment. */
export async function runFirstComment(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const postId = payload.postId;
  if (typeof postId !== 'string' || !UUID.test(postId)) return;
  const ready = await asWorker(accountId, async (tx): Promise<{ row: Row } | { result: Result } | null> => {
    const [row] = await tx.$queryRaw<Row[]>`SELECT p.updated_at < now() - interval '1 day' AS late, p.media_id, p.first_comment, p.first_comment_status AS status, p.instagram_account_id::text AS instagram_account_id,
        a.connection_kind, a.access_token_enc
      FROM instagram_scheduled_posts p JOIN instagram_accounts a ON a.account_id=p.account_id AND a.id=p.instagram_account_id
      WHERE p.account_id=${accountId}::uuid AND p.id=${postId}::uuid AND p.status='published' AND p.media_id IS NOT NULL AND p.first_comment_status IN ('waiting','unknown')`;
    if (!row) return null;
    const result = await recorded(tx, accountId, postId);
    if (result) return { result };
    if (row.status !== 'waiting') return null;
    // updated_at: when the comment began to wait, as little else changes a published post's row.
    const block = row.late ? 'not_sent' : await commentBlock(tx, accountId, row);
    return block ? { result: { status: 'failed', reason: block } } : { row };
  });
  if (!ready) return;
  if ('result' in ready) return store(accountId, postId, ready.result);
  const { row } = ready;
  const token = readToken(row);
  if (!token) return;
  try {
    const { commentId } = await dispatchOnce(accountId, firstCommentKey(postId), async () => {
      try {
        return await onConnection(row.connection_kind, () => commentOnMedia(row.media_id, token, row.first_comment));
      } catch (error) {
        // Meta's own trouble also comes as a 400, and the comment may be there all the same: unclear, like a 5xx. Too many calls is a clear no.
        if (error instanceof MetaApiError && !isMetaThrottle(error) && verdict(error).is === 'unclear') throw new MetaApiError('Meta API error: comment', { httpStatus: 502 });
        throw error;
      }
    });
    await store(accountId, postId, { status: 'posted', commentId: commentId ?? null });
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      const result = await asWorker(accountId, (tx) => recorded(tx, accountId, postId));
      if (result) await store(accountId, postId, result);
      return;
    }
    if (!(error instanceof MetaApiError) && !refusedBeforeProvider(error)) throw error;
    await store(accountId, postId, { status: 'failed', reason: isMetaThrottle(error) ? 'rate_limited' : verdict(error).code });
  }
}
