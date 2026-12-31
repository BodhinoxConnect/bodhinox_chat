// The flow builder's post picker (Stage 2, 2D): an Instagram account's recent
// posts for the comment trigger. Readable by anyone who may edit flows
// (agent and up), unlike the comment-rule picker (admin, comments permission):
// listing posts needs only the basic scope and writes nothing anywhere.
//
// The account is checked as the member first (withTenant + RLS), so another
// workspace's id is a 404 before the token is loaded; the token is read as the
// worker, used only for GET /{ig-user-id}/media and never returned or logged.
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { flowsForPost, type PostFlow } from './comment-flows';
import { igCommentSellingEnabled, instagramConfig } from './config';
import { asWorker, loadAccountSecretTx, readToken, type InstagramActor } from './connection';
import { InstagramError } from './errors';
import { InstagramGraphInputError, isMetaThrottle, isMetaTokenInvalid, listMediaPage, type InstagramMedia, type InstagramMediaPage, onConnection } from './graph';
import { postLinkCode } from './post-link';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One page of the account's posts and reels, newest first, after the cursor
 * `after` from an earlier page. Refusals: instagram_not_enabled
 * while off; forbidden below agent; not_found for a malformed or another
 * workspace's id; instagram_account_disconnected; the plan's PlanLimitError.
 * Meta failures become fixed codes (instagram_token_invalid, rate_limited,
 * meta_error), never Meta's text; a malformed cursor is invalid_request.
 */
export async function listPickerMedia(actor: InstagramActor, instagramAccountId: string, after?: string): Promise<InstagramMediaPage> {
  return readMedia(actor, instagramAccountId, (kind, igUserId, token) => onConnection(kind, () => listMediaPage(igUserId, token, after)));
}

/** 8 pages of 50: the newest 400 posts. */
const LINK_PAGES = 8;

/**
 * A06 (130): the account's post a link belongs to, or null when it is not among the newest 400, and the flows that listen on
 * its comments. Only the code in the link is used, compared with the posts' own addresses, page by page until it is found; the
 * link itself is never opened. Backlog 270 (IG_COMMENT_SELLING_ENABLED): a post not found says why: `not_this_account`, all posts
 * were read, or `too_old`, the newest 400 were and there are more. Refusals as listPickerMedia; a text that is no post link is invalid_request.
 */
export async function findPostByLink(actor: InstagramActor, instagramAccountId: string, link: string): Promise<{ post: InstagramMedia | null; flows: PostFlow[]; reason?: 'not_this_account' | 'too_old' }> {
  const code = postLinkCode(link);
  if (!code) throw new InstagramError('invalid_request');
  let newest: InstagramMedia[] = [];
  let reason: 'not_this_account' | 'too_old' = 'too_old';
  const post = await readMedia(actor, instagramAccountId, async (kind, igUserId, token) => {
    let after: string | undefined;
    for (let page = 0; page < LINK_PAGES; page++) {
      const { media, next } = await onConnection(kind, () => listMediaPage(igUserId, token, after));
      if (page === 0) newest = media;
      const post = media.find((m) => postLinkCode(m.permalink) === code);
      if (!next) reason = 'not_this_account';
      if (post || !next) return post ?? null;
      after = next;
    }
    return null;
  });
  if (!post) return { post, flows: [], ...(igCommentSellingEnabled() ? { reason } : {}) };
  // As the worker, like the engine: which post a "next post" flow is bound to is in its runs. Only flow ids leave here.
  return { post, flows: await asWorker(actor.accountId, (tx) => flowsForPost(tx, { accountId: actor.accountId, instagramAccountId }, post.id, newest)) };
}

/** Checks the member, the plan and the account, then reads with the account's own token and connection kind. */
async function readMedia<T>(actor: InstagramActor, instagramAccountId: string, read: (kind: string | null, igUserId: string, token: string) => Promise<T>): Promise<T> {
  if (!instagramConfig()) throw new InstagramError('instagram_not_enabled');
  if (!hasMinRole(actor.role, 'agent')) throw new InstagramError('forbidden');
  if (!UUID.test(instagramAccountId)) throw new InstagramError('not_found');
  await withTenant(actor, async (tx) => {
    await requireFeature(tx, actor.accountId, 'instagram');
    const [account] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM instagram_accounts WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid`;
    if (!account) throw new InstagramError('not_found');
    if (account.status === 'disconnected') throw new InstagramError('instagram_account_disconnected');
  });
  const secret = await asWorker(actor.accountId, (tx) => loadAccountSecretTx(tx, actor.accountId, instagramAccountId));
  if (!secret || secret.status === 'disconnected') throw new InstagramError('instagram_account_disconnected');
  const token = readToken(secret);
  if (!token) throw new InstagramError('instagram_token_invalid');
  try {
    return await read(secret.connection_kind, secret.ig_user_id, token);
  } catch (error) {
    if (error instanceof InstagramGraphInputError) throw new InstagramError('invalid_request');
    if (isMetaTokenInvalid(error)) throw new InstagramError('instagram_token_invalid');
    if (isMetaThrottle(error)) throw new InstagramError('rate_limited');
    throw new InstagramError('meta_error');
  }
}
