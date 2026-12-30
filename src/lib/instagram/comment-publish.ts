// v3.3-a: what the publish checks of comment automations need from the server: the two switches and, per Instagram
// account, the fewest public reply wordings an admin asks for (instagram_accounts.public_reply_min_wordings). v3.3-b: also the
// two switches of the default reply and "Ask to follow" options.
import type { TenantTransaction } from '@/lib/db/tenant';
import type { CommentPublishContext } from '@/lib/flows/instagram-validation';
import { igCommentMatchV2Enabled, igDefaultReplyV2Enabled, igFollowGateV2Enabled, igPublicReplyV2Enabled } from './config';

export async function commentPublishContext(tx: TenantTransaction, accountId: string): Promise<CommentPublishContext> {
  const context: CommentPublishContext = { matchV2: igCommentMatchV2Enabled(), replyV2: igPublicReplyV2Enabled(),
    defaultReplyV2: igDefaultReplyV2Enabled(), followGateV2: igFollowGateV2Enabled() };
  if (!context.replyV2) return context;
  const rows = await tx.$queryRaw<{ id: string; minimum: number }[]>`SELECT id::text AS id, public_reply_min_wordings AS minimum
    FROM instagram_accounts WHERE account_id=${accountId}::uuid AND status<>'disconnected' AND public_reply_min_wordings>1`;
  return { ...context, minWordings: Object.fromEntries(rows.map((row) => [row.id, row.minimum])) };
}
