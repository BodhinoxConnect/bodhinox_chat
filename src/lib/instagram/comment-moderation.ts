// Instagram comment moderation by hand (igp-d, behind INSTAGRAM_COMMENT_MODERATION_ENABLED): admins read a post's
// comments and reply to, hide, show or delete one, or turn the post's comments off or on.
//
//   listModerationComments   the comments as Meta has them now, with the post's newest actions. Nothing is stored.
//   requestCommentAction     one instagram_comment_actions row, its instagram.comment_action job and an audit row in
//        one transaction, so the 202 never outruns the work. One queued action per comment (or post) at a time.
//   getCommentAction         the state of one action, for the page's polling. Never calls Meta.
//   handleCommentActionJob   the worker runs the action once through dispatchOnce (one outbound intent per row). An
//        unclear answer settles the row as 'unknown' ("Check on Instagram") and is never repeated; after the call may
//        have started the handler never throws, so the job is never retried into a second call.
//
// The account's rules queue the same 'hide' row and job with source 'auto' (igp-e, comment-auto-hide.ts). It runs the same
// way, but writes no audit row: strangers decide how many there are.
//
// The member's workspace is checked under RLS before the worker role reads the token. Comment text, reply text,
// usernames and tokens are never logged; audit rows keep ids only.
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { auditTx, enqueueJobTx } from '@/lib/payments/ledger';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { commentActionJobKey as jobKey, type AutoHideReason } from './comment-auto-hide';
import { instagramCommentAutoHideEnabled, instagramCommentModerationEnabled, instagramConfig, missingScopes } from './config';
import { asWorker, isUniqueViolation, readToken, type InstagramActor } from './connection';
import { InstagramError } from './errors';
import {
  deleteComment, getMediaCommentsEnabled, InstagramGraphInputError, isMetaThrottle, isMetaTokenInvalid, listMediaComments, onConnection,
  replyToComment, setCommentHidden, setMediaCommentsEnabled, validCommentReply, type ModerationCommentPage, type ModerationReply,
} from './graph';
import { INSTAGRAM_COMMENT_ACTION_JOB } from './jobs';

export const MODERATION_ACTIONS = ['reply', 'hide', 'unhide', 'delete', 'comments_off', 'comments_on'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];
export type ModerationActionStatus = 'queued' | 'done' | 'failed' | 'unknown';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IG_ID = /^\d{1,32}$/;

/** Answered as 409 with the code: an action on this comment or post is still running. */
export class CommentModerationError extends Error {
  constructor(readonly code: 'action_in_progress') {
    super(`Instagram comment moderation: ${code}`);
    this.name = 'CommentModerationError';
  }
}

export interface ModerationReplyView {
  id: string; text: string | null; username: string | null; hidden: boolean | null; timestamp: string | null;
  /** Written by the account itself: Meta never hides it. */
  own: boolean;
}
export interface ModerationCommentView extends ModerationReplyView { likeCount: number | null; replies: ModerationReplyView[] }
export interface ModerationActionView {
  id: string; commentId: string | null; action: ModerationAction; status: ModerationActionStatus; errorCode: string | null; createdAt: string;
  /** 'auto': hidden by the account's rules, for this reason (igp-e). */
  source: 'manual' | 'auto'; reason: AutoHideReason | null;
}
export interface ModerationPage {
  comments: ModerationCommentView[];
  next: string | null;
  /** Null when Meta did not say (or on a later page). */
  commentsEnabled: boolean | null;
  /** For the comments and replies on this page and the post itself, newest first. */
  actions: ModerationActionView[];
}

export type CommentActionInput =
  | { action: 'reply'; mediaId: string; commentId: string; text: string }
  | { action: 'hide' | 'unhide' | 'delete'; mediaId: string; commentId: string }
  | { action: 'comments_off' | 'comments_on'; mediaId: string };

function precheck(actor: InstagramActor): void {
  if (!instagramConfig() || !instagramCommentModerationEnabled()) throw new InstagramError('instagram_not_enabled');
  if (!hasMinRole(actor.role, 'admin')) throw new InstagramError('forbidden');
}

interface AccountSecret {
  ig_user_id: string; username: string | null; access_token_enc: string | null; status: string; scopes: string[] | null; connection_kind: string | null;
}

/** Worker role: the account with its encrypted token. Callers checked the workspace. */
async function loadSecret(accountId: string, instagramAccountId: string): Promise<AccountSecret | null> {
  const [row] = await asWorker(accountId, (tx) => tx.$queryRaw<AccountSecret[]>`
    SELECT ig_user_id, username, access_token_enc, status, scopes, connection_kind FROM instagram_accounts
    WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid`);
  return row ?? null;
}

async function loadAccount(actor: InstagramActor, instagramAccountId: string): Promise<{ secret: AccountSecret; token: string }> {
  if (!UUID.test(instagramAccountId)) throw new InstagramError('not_found');
  await withTenant(actor, async (tx) => {
    await requireFeature(tx, actor.accountId, 'instagram');
    const [account] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM instagram_accounts WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid`;
    if (!account) throw new InstagramError('not_found');
    if (account.status === 'disconnected') throw new InstagramError('instagram_account_disconnected');
  });
  const secret = await loadSecret(actor.accountId, instagramAccountId);
  if (!secret || secret.status === 'disconnected') throw new InstagramError('instagram_account_disconnected');
  if (missingScopes(secret.scopes ?? [], 'comments').length) throw new InstagramError('instagram_permission_missing');
  const token = readToken(secret);
  if (!token) throw new InstagramError('instagram_token_invalid');
  return { secret, token };
}

export async function listModerationComments(actor: InstagramActor, instagramAccountId: string, mediaId: string, after?: string): Promise<ModerationPage> {
  precheck(actor);
  if (!IG_ID.test(mediaId)) throw new InstagramError('invalid_request');
  const { secret, token } = await loadAccount(actor, instagramAccountId);
  const kind = secret.connection_kind;
  let page: ModerationCommentPage;
  let commentsEnabled: boolean | null = null;
  try {
    [page, commentsEnabled] = await Promise.all([
      onConnection(kind, () => listMediaComments(mediaId, token, after)),
      // Only a hint for the switch on the page: a failure leaves it unknown.
      after === undefined ? onConnection(kind, () => getMediaCommentsEnabled(mediaId, token)).catch(() => null) : null,
    ]);
  } catch (error) {
    if (error instanceof InstagramGraphInputError) throw new InstagramError('invalid_request');
    if (isMetaTokenInvalid(error)) throw new InstagramError('instagram_token_invalid');
    if (isMetaThrottle(error)) throw new InstagramError('rate_limited');
    throw new InstagramError('meta_error');
  }
  // Only what is on screen, and one row per comment, action and kind (not failed, failed by hand, failed automatically):
  // strangers decide how many automatic hides a post has, so a "newest 50" would push out an older action that still needs a
  // look. The readers in the panel (uncheckedTargets, autoHideReasons, failedAutoHides) need no more than these.
  const shown = page.comments.flatMap((row) => [row.id, ...row.replies.map((reply) => reply.id)]);
  const actions = await withTenant(actor, (tx) => tx.$queryRaw<{ id: string; comment_id: string | null; action: ModerationAction;
    status: ModerationActionStatus; error_code: string | null; created_at: Date; source: 'manual' | 'auto'; reason: AutoHideReason | null }[]>`
    SELECT id::text AS id, comment_id, action, status, error_code, created_at, source, reason FROM (
      SELECT DISTINCT ON (comment_id, action, status='failed', status='failed' AND source='auto') * FROM instagram_comment_actions
      WHERE account_id=${actor.accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid AND media_id=${mediaId}
        AND (comment_id IS NULL OR comment_id = ANY(${shown}::text[]))
      ORDER BY comment_id, action, status='failed', status='failed' AND source='auto', created_at DESC, id DESC) newest
    ORDER BY created_at DESC, id DESC`);
  const username = secret.username?.toLowerCase();
  const view = (row: ModerationReply): ModerationReplyView => ({
    id: row.id, text: row.text, username: row.username, hidden: row.hidden, timestamp: row.timestamp,
    own: row.fromId === secret.ig_user_id || (!!username && row.username?.toLowerCase() === username),
  });
  return {
    comments: page.comments.map((row) => ({ ...view(row), likeCount: row.likeCount, replies: row.replies.map(view) })),
    next: page.next,
    commentsEnabled,
    actions: actions.map((row) => ({
      id: row.id, commentId: row.comment_id, action: row.action, status: row.status, errorCode: row.error_code,
      createdAt: new Date(row.created_at).toISOString(), source: row.source, reason: row.reason,
    })),
  };
}

/**
 * A queued row whose job ended without settling it (out of attempts, or an older worker that does not know the job)
 * would block its comment for good. Its outcome is not known, so it is settled as 'unknown', never run again.
 */
async function settleAbandoned(accountId: string, instagramAccountId: string, target: string): Promise<boolean> {
  return (await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_actions a SET status='unknown', error_code='outcome_unknown'
    WHERE a.account_id=${accountId}::uuid AND a.instagram_account_id=${instagramAccountId}::uuid
      AND COALESCE(a.comment_id, a.media_id)=${target} AND a.status='queued'
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=a.account_id
        AND j.dedupe_key='igca:' || a.account_id::text || ':' || a.id::text AND j.status IN ('pending','running'))`)) > 0;
}

export async function requestCommentAction(actor: InstagramActor, instagramAccountId: string, input: CommentActionInput): Promise<{ id: string; status: 'queued' }> {
  precheck(actor);
  const commentId = 'commentId' in input ? input.commentId : null;
  const text = input.action === 'reply' ? input.text.trim() : null;
  if (!IG_ID.test(input.mediaId) || (commentId !== null && !IG_ID.test(commentId)) || (text !== null && !validCommentReply(text)))
    throw new InstagramError('invalid_request');
  // A disconnected account or a missing permission is refused here, not queued to fail.
  await loadAccount(actor, instagramAccountId);
  const insert = () => withTenant(actor, async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO instagram_comment_actions(account_id, instagram_account_id, media_id, comment_id, action, reply_text, requested_by)
      VALUES(${actor.accountId}::uuid, ${instagramAccountId}::uuid, ${input.mediaId}, ${commentId}, ${input.action}, ${text}, ${actor.userId}::uuid)
      RETURNING id::text AS id`;
    await enqueueJobTx(tx, actor.accountId, INSTAGRAM_COMMENT_ACTION_JOB, { accountId: actor.accountId, actionId: row.id }, jobKey(actor.accountId, row.id));
    await auditTx(tx, actor.accountId, actor.userId, `instagram.comment.${input.action}`, row.id,
      { instagram_account_id: instagramAccountId, media_id: input.mediaId, comment_id: commentId });
    return row.id;
  });
  for (let attempt = 0; ; attempt++) {
    try {
      return { id: await insert(), status: 'queued' };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      if (attempt === 0 && await settleAbandoned(actor.accountId, instagramAccountId, commentId ?? input.mediaId)) continue;
      throw new CommentModerationError('action_in_progress');
    }
  }
}

export interface CommentActionState {
  id: string; action: ModerationAction; commentId: string | null; status: ModerationActionStatus; errorCode: string | null; resultId: string | null;
}

export async function getCommentAction(actor: InstagramActor, instagramAccountId: string, actionId: string): Promise<CommentActionState> {
  precheck(actor);
  if (!UUID.test(instagramAccountId) || !UUID.test(actionId)) throw new InstagramError('not_found');
  const [row] = await withTenant(actor, (tx) => tx.$queryRaw<CommentActionState[]>`
    SELECT id::text AS id, action, comment_id AS "commentId", status, error_code AS "errorCode", result_id AS "resultId"
    FROM instagram_comment_actions WHERE account_id=${actor.accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid
      AND id=${actionId}::uuid`);
  if (!row) throw new InstagramError('not_found');
  return row;
}

// ---------------------------------------------------------------- worker

interface ActionRow {
  id: string; instagram_account_id: string; media_id: string; comment_id: string | null; action: ModerationAction; reply_text: string | null; status: string;
  requested_by: string | null; source: 'manual' | 'auto';
}

async function run(row: ActionRow, kind: string | null, token: string): Promise<{ replyId: string | null }> {
  const comment = row.comment_id ?? '';
  switch (row.action) {
    case 'reply': return onConnection(kind, () => replyToComment(comment, token, row.reply_text ?? ''));
    case 'hide': await onConnection(kind, () => setCommentHidden(comment, token, true)); break;
    case 'unhide': await onConnection(kind, () => setCommentHidden(comment, token, false)); break;
    case 'delete': await onConnection(kind, () => deleteComment(comment, token)); break;
    case 'comments_off': await onConnection(kind, () => setMediaCommentsEnabled(row.media_id, token, false)); break;
    case 'comments_on': await onConnection(kind, () => setMediaCommentsEnabled(row.media_id, token, true)); break;
  }
  return { replyId: null };
}

/** A refusal that certainly changed nothing on Instagram -> failed with a fixed code; anything else is unclear. */
function outcomeOf(error: unknown): ['failed' | 'unknown', string] {
  if (error instanceof UncertainDispatchError) return ['unknown', 'outcome_unknown'];
  if (isMetaTokenInvalid(error)) return ['failed', 'token_invalid'];
  if (isMetaThrottle(error)) return ['failed', 'rate_limited'];
  if (error instanceof InstagramGraphInputError) return ['failed', 'invalid'];
  if (error instanceof Error && error.name === 'StagingSendRefusedError') return ['failed', 'staging_refused'];
  if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) return ['failed', 'meta_rejected'];
  return ['unknown', 'outcome_unknown'];
}

/** The instagram.comment_action job. */
export async function handleCommentActionJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const actionId = payload.actionId;
  if (typeof actionId !== 'string' || !UUID.test(actionId)) return;
  const [row] = await asWorker(accountId, (tx) => tx.$queryRaw<ActionRow[]>`
    SELECT id::text AS id, instagram_account_id::text AS instagram_account_id, media_id, comment_id, action, reply_text, status, requested_by::text AS requested_by, source
    FROM instagram_comment_actions WHERE account_id=${accountId}::uuid AND id=${actionId}::uuid`);
  if (!row || row.status !== 'queued') return;
  const settle = (status: 'done' | 'failed' | 'unknown', errorCode: string | null, resultId: string | null = null) =>
    asWorker(accountId, async (tx) => {
      const settled = await tx.$executeRaw`UPDATE instagram_comment_actions SET status=${status}, error_code=${errorCode}, result_id=${resultId}
        WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status='queued'`;
      // The request is audited when it is made; this says how it ended, and outlives the action row (90 days).
      if (settled && row.source !== 'auto') await auditTx(tx, accountId, row.requested_by, `instagram.comment.${row.action}.${status}`, row.id, { error_code: errorCode });
    });

  // Turned off after the click: no Meta call.
  if (!instagramConfig() || !instagramCommentModerationEnabled()) return void await settle('failed', 'disabled');
  if (row.source === 'auto' && !instagramCommentAutoHideEnabled()) return void await settle('failed', 'disabled');
  const secret = await loadSecret(accountId, row.instagram_account_id);
  const token = secret && secret.status !== 'disconnected' ? readToken(secret) : null;
  if (!secret || !token) return void await settle('failed', 'account_unavailable');
  if (missingScopes(secret.scopes ?? [], 'comments').length) return void await settle('failed', 'permission_missing');

  const key = `ig-comment-action:${row.id}`;
  let outcome: Parameters<typeof settle>;
  try {
    const result = await dispatchOnce(accountId, key, () => run(row, secret.connection_kind, token));
    outcome = ['done', null, result?.replyId ?? null];
  } catch (error) {
    // No intent: it failed before Instagram could be called (a database error on the claim), so the job may retry.
    const intent = await asWorker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`}`);
    if (!intent.length) throw error;
    outcome = outcomeOf(error);
    console.error('[instagram] comment action not completed', { category: error instanceof Error ? error.name : 'Error' });
  }
  // Safe to let this throw: the intent is claimed, so a retry of the job reads its outcome and calls nothing.
  await settle(...outcome);
}
