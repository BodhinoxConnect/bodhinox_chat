// The two times adFreeWindow (free-window.ts) counts from, for a conversation aliased `c`: its newest ad referral, and the
// first team or bot message that went out within 24 hours after it.
import { Prisma } from '@prisma/client';

const REFERRAL_AT = Prisma.sql`(SELECT max(ar.created_at) FROM ad_referrals ar WHERE ar.account_id = c.account_id AND ar.conversation_id = c.id)`;

export const AD_WINDOW_COLUMNS = Prisma.sql`${REFERRAL_AT} AS ad_referral_at,
  (SELECT min(am.created_at) FROM messages am WHERE am.account_id = c.account_id AND am.conversation_id = c.id
    AND am.sender_type IN ('agent','bot') AND am.status IN ('sent','delivered','read')
    AND am.created_at > ${REFERRAL_AT} AND am.created_at <= ${REFERRAL_AT} + interval '24 hours') AS ad_first_reply_at`;
