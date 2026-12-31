/**
 * What ends a repeated message before its last day, and telling its maker (A04 218). Without the senders, so the routes and the contact
 * merge can use it. The alert names no customer and holds no text of the message.
 */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getLocaleT, memberEmailLocales } from '@/lib/i18n/email-locale';
import { conversationLink } from '@/lib/notifications/emit';
import { conversationVisibleSql } from './inbox-scope';
import { createNotification } from './notify';
import type { RepeatStop } from './schedule-tools-contract';

/** The maker's role in the chats, as a member's own requests have it (SESSION_ROLE_SQL); no row: no longer in the team. */
const MAKER_ROLE = `(SELECT CASE WHEN mkl.base_role = 'admin' AND mkl.access->>'chats' = 'admin' THEN 'admin' ELSE mkm.role END
  FROM account_memberships mkm LEFT JOIN account_roles mkl ON mkl.account_id = mkm.account_id AND mkl.id = mkm.custom_role_id
  WHERE mkm.account_id = s.account_id AND mkm.user_id = s.created_by_user_id)`;
/**
 * SQL: why the repeat of row `s` in chat `c` with contact `ct` must end now (RepeatStop), or null. A chat that was closed and opened
 * again since a person last touched the repeat counts as closed. The maker comes first: whoever may not see the chat learns nothing else.
 */
export const REPEAT_STOP_SQL = Prisma.raw(`(CASE
  WHEN COALESCE(${MAKER_ROLE}, 'viewer') = 'viewer' OR NOT ${conversationVisibleSql('c', 's.created_by_user_id', MAKER_ROLE)} THEN 'creator_left'
  WHEN ct.blocked_at IS NOT NULL THEN 'contact_blocked'
  WHEN (CASE WHEN c.channel = 'instagram' THEN ct.instagram_opted_out_at ELSE ct.opted_out_at END) IS NOT NULL THEN 'opted_out'
  WHEN c.spam_at IS NOT NULL THEN 'spam'
  WHEN c.status = 'closed' OR c.reopened_at > s.updated_at THEN 'conversation_closed' END)`);

/** Why `userId` could not start (or go on with) a repeat in this chat now; null when nothing is in the way. */
export async function repeatStopFor(tx: TenantTransaction, accountId: string, conversationId: string, userId: string): Promise<RepeatStop | null> {
  const [row] = await tx.$queryRaw<{ stop: RepeatStop | null }[]>`SELECT ${REPEAT_STOP_SQL} AS stop
    FROM conversations c JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    CROSS JOIN (SELECT ${accountId}::uuid AS account_id, ${userId}::uuid AS created_by_user_id, now() AS updated_at) s
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`;
  return row ? row.stop : 'conversation_closed';
}

/** Which message of a repeat ended it, where, and who made it. */
export interface EndedRepeat { id: string; conversation_id: string; created_by_user_id: string | null }

/** One alert to the maker, in their language, that the repeat goes on no longer and why. Once per message, whatever is repeated. */
export async function tellMaker(tx: TenantTransaction, accountId: string, row: EndedRepeat, why: RepeatStop | 'skips' | 'send_failed' | 'unclear' | 'merged'): Promise<void> {
  const maker = row.created_by_user_id;
  const locale = maker && (await memberEmailLocales(tx, accountId, [maker])).get(maker);
  if (!maker || !locale) return;
  const t = getLocaleT(locale, 'Inbox.scheduled.repeatStopped');
  // Whoever may not see the chat any more gets no way into it.
  const chat = why === 'creator_left' ? null : row.conversation_id;
  await createNotification(tx, { accountId, userIds: [maker], event: 'automation_notice', title: t('title'), body: t(why), conversationId: chat,
    link: chat && conversationLink(chat), dedupeKey: `repeat-stopped:${row.id}` });
}

/** The live repeats crm_merge_contacts will end: both contacts have one, in chats on the same number. `conversation_id` is the kept chat. */
export function repeatsEndedByMerge(tx: TenantTransaction, accountId: string, keepId: string, mergedId: string): Promise<EndedRepeat[]> {
  return tx.$queryRaw<EndedRepeat[]>`SELECT s.id::text AS id,kc.id::text AS conversation_id,s.created_by_user_id::text AS created_by_user_id
    FROM scheduled_replies s JOIN conversations mc ON mc.account_id=s.account_id AND mc.id=s.conversation_id AND mc.channel='whatsapp'
    JOIN conversations kc ON kc.account_id=mc.account_id AND kc.contact_id=${keepId}::uuid AND kc.channel='whatsapp' AND kc.whatsapp_config_id IS NOT DISTINCT FROM mc.whatsapp_config_id
    WHERE s.account_id=${accountId}::uuid AND mc.contact_id=${mergedId}::uuid AND s.repeat_rule IS NOT NULL AND s.status IN ('pending','paused')
      AND EXISTS (SELECT 1 FROM scheduled_replies k WHERE k.account_id=kc.account_id AND k.conversation_id=kc.id AND k.repeat_rule IS NOT NULL AND k.status IN ('pending','paused','sending'))`;
}
