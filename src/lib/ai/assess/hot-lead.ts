// v3.4-a: stores a hot score, sends the chat that crossed the hot line through the lead rules once, and tells the team, at most once per
// contact in HOT_LEAD_ALERT_DAYS. All in the assessment's worker transaction, so a score is never kept without its alert. The memory is
// ai_assessments.hot_alerted_at: it goes with the contact when it is erased and moves with it when it is merged.

import type { TenantTransaction } from '@/lib/db/tenant';
import { lockConversation, routeHotLead } from '@/lib/inbox/lifecycle';
import { notifyHotLeadTx } from '@/lib/notifications/emit';
import { readLastLeadScore, replaceAssessment, type NewAssessment } from './repo';
import { LEAD_BOUNDS } from './temperature';

/** Shorter than the 30 days superseded assessments are kept (../retention.ts). */
export const HOT_LEAD_ALERT_DAYS = 7;

const belowHot = (score: number | null) => score === null || score < LEAD_BOUNDS.hot[0];

/** For a row with a score from LEAD_BOUNDS.hot up. A row without a score neither alerts nor counts as "below" for the next one. */
export async function storeHotLead(tx: TenantTransaction, row: NewAssessment): Promise<void> {
  const { accountId, contactId, conversationId } = row;
  // Contact, then chat, as a merge or an erasure locks them; the chat before anything else, as inbound.actions does.
  const [contact] = await tx.$queryRaw<{ blocked_at: Date | null }[]>`SELECT blocked_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR KEY SHARE`;
  const chat = await lockConversation(tx, accountId, conversationId);
  // One hot score of a contact at a time: two chats of it cannot both be the first.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hot-lead:${accountId}:${contactId}`}, 0))`;
  const chatCrossed = belowHot(await readLastLeadScore(tx, accountId, contactId, conversationId));
  const contactCrossed = belowHot(await readLastLeadScore(tx, accountId, contactId));
  const assessmentId = await replaceAssessment(tx, row);
  // Spam, or a contact blocked since the message: as for a new message of theirs, nobody is told and nobody gets the chat.
  if (!chat || chat.spam_at || contact?.blocked_at) return;
  // Routed first: with somebody assigned only that member is told.
  if (chatCrossed) await routeHotLead(tx, { accountId, conversationId, contactId, chat, leadScore: row.leadScore });
  if (!contactCrossed) return;
  const first = await tx.$executeRaw`UPDATE ai_assessments SET hot_alerted_at=now()
    WHERE account_id=${accountId}::uuid AND id=${assessmentId}::uuid AND NOT EXISTS (SELECT 1 FROM ai_assessments a
      WHERE a.account_id=${accountId}::uuid AND a.contact_id=${contactId}::uuid AND a.lead_score IS NOT NULL
        AND a.hot_alerted_at > now() - make_interval(days => ${HOT_LEAD_ALERT_DAYS}))`;
  if (first) await notifyHotLeadTx(tx, { accountId, conversationId, contactId, assessmentId });
}
