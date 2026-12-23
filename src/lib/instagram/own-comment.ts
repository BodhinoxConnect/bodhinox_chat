// Telling the account's own comments apart, for the webhook (process-webhook.ts) and the AI comment replies (ai-comments.ts).
import type { ParsedComment } from './process-webhook';

const bareUsername = (value: string | null | undefined): string => (value ?? '').trim().toLowerCase().replace(/^@/, '');

/**
 * The account's own comment (a reply made in the Instagram app). By id always; with `usernameGuard` (igp-a) also by
 * username, because the comments webhook may name the account by another id. An unknown username never matches.
 */
export function isOwnComment(comment: Pick<ParsedComment, 'fromIgsid' | 'fromUsername'>, accountIgId: string,
  accountUsername: string | null, usernameGuard: boolean): boolean {
  if (comment.fromIgsid === accountIgId) return true;
  const own = bareUsername(accountUsername);
  return usernameGuard && own !== '' && bareUsername(comment.fromUsername) === own;
}

/** Whether the usernames can tell this comment from the account's own: Meta sent the commenter's, and the account's is stored. */
export const ownCommentTold = (comment: Pick<ParsedComment, 'fromUsername'>, accountUsername: string | null): boolean =>
  bareUsername(comment.fromUsername) !== '' && bareUsername(accountUsername) !== '';

/**
 * Whether an own comment can be told apart. Unified Login may name the account by another id in its own comments, so
 * without a stored username nothing is hidden automatically.
 */
export const ownCommentsKnown = (connectionKind: string | null | undefined, accountUsername: string | null | undefined): boolean =>
  connectionKind !== 'facebook_page' || bareUsername(accountUsername) !== '';
