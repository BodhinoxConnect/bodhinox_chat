// v3.3-a: whose turn it is among an automation's public reply wordings (IG_PUBLIC_REPLY_V2_ENABLED), and the
// commenter's @username in one. Called only by postCommentPublicReply (private-reply.ts), which owns the send: nothing
// here sends, and one public reply per comment is decided there and by dispatchOnce.
//
// The turn is kept per Instagram account (instagram_public_reply_cursors), so two automations on one account do not
// post the same wording twice in a row. Only a hash of the last wording is kept. The username is read from Meta when
// the chosen wording has it; it is never stored or logged.
import { createHash } from 'node:crypto';
import type { TenantTransaction } from '@/lib/db/tenant';
import { fillUsername, hasUsernameToken } from './comment-matching';
import { getComment, onConnection, validCommentReply } from './graph';

/** next_index wraps here: 60 divides by every list length from 1 to 5. */
const TURNS = 60;

const hashOf = (text: string): string => createHash('sha256').update(text.trim()).digest('hex');

/**
 * The next wording of `wordings` (1 to 5) for this account, recorded on the comment's event. Runs in the caller's
 * transaction with the event row locked; the cursor row is locked until it commits, so comments answered at the same
 * time take different turns. The wording posted last is skipped while another one exists.
 */
export async function takeNextWording(tx: TenantTransaction, accountId: string, instagramAccountId: string, eventId: string,
  wordings: readonly string[]): Promise<string> {
  const [cursor] = await tx.$queryRaw<{ next_index: number; last_text_hash: string | null }[]>`
    INSERT INTO instagram_public_reply_cursors(account_id, instagram_account_id) VALUES (${accountId}::uuid, ${instagramAccountId}::uuid)
    ON CONFLICT (account_id, instagram_account_id) DO UPDATE SET updated_at=now() RETURNING next_index, last_text_hash`;
  let turn = cursor.next_index;
  for (let step = 0; step < wordings.length; step++) {
    const candidate = cursor.next_index + step;
    if (hashOf(wordings[candidate % wordings.length]) === cursor.last_text_hash) continue;
    turn = candidate;
    break;
  }
  const index = turn % wordings.length;
  await tx.$executeRaw`UPDATE instagram_public_reply_cursors
    SET next_index=${(turn + 1) % TURNS}::smallint, last_text_hash=${hashOf(wordings[index])}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid`;
  await tx.$executeRaw`UPDATE instagram_comment_events SET public_reply_variant=${index}::smallint
    WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid`;
  return wordings[index];
}

/** The wording ready to post. Its username is read only when it has one; a failed read posts it without the username. */
export async function withCommenterUsername(text: string, commentId: string, token: string, connectionKind: string | null): Promise<string> {
  if (!hasUsernameToken(text)) return text;
  const username = await onConnection(connectionKind, () => getComment(commentId, token)).then((comment) => comment.username, () => null);
  return fillUsername(text, username, validCommentReply);
}
