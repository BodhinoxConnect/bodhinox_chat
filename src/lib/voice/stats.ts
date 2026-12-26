// The AI calls of the last 30 days in five numbers, for the Calling agent page (ca2-e). Read only, app role. Confirmed calls
// this member may see (voiceCallVisibleSql, the rule of the list), never a browser test. Ranges, charts and cost: ca7-d.
import { Prisma } from '@prisma/client';

import { withoutJit } from '@/lib/calls/call-list';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { VOICE_TALK_SECONDS, voiceCallVisibleSql, voiceMissedSql, voiceReturnedSql } from './call-list';
import { voiceProvenSql } from './confirmation';

export const VOICE_STATS_DAYS = 30;

export interface VoiceStats {
  /** Every call, also one whose outcome is not known; so not always answered + missed. */
  calls: number;
  answered: number;
  missed: number;
  /** Missed calls whose caller was reached later. */
  returned: number;
  talk_seconds: number;
}

const VISIBLE = Prisma.raw(voiceCallVisibleSql('c'));
const MISSED = Prisma.raw(voiceMissedSql('c'));
const RETURNED = Prisma.raw(voiceReturnedSql('c'));

export async function voiceStats(ctx: TenantContext): Promise<VoiceStats> {
  return withTenant(ctx, async (tx) => {
    await withoutJit(tx);
    const [stats] = await tx.$queryRaw<VoiceStats[]>(Prisma.sql`
      SELECT count(*)::int AS calls, count(c.answered_at)::int AS answered, count(*) FILTER (WHERE ${MISSED})::int AS missed,
        count(*) FILTER (WHERE CASE WHEN ${MISSED} THEN ${RETURNED} END)::int AS returned, COALESCE(sum(${VOICE_TALK_SECONDS}), 0)::int AS talk_seconds
      FROM voice_calls c
      WHERE c.account_id = ${ctx.accountId}::uuid AND c.started_at > now() - make_interval(days => ${VOICE_STATS_DAYS}::int)
        AND c.channel <> 'web_test' AND ${voiceProvenSql('c')} AND ${VISIBLE}`);
    return stats;
  });
}
