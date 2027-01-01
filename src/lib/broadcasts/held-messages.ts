/**
 * Campaign messages Meta holds to check the reactions first (backlog 70 b). Meta says so in its answer to the send
 * (meta-api MetaSendResult.held), releases them later or drops them, and tells us only in the usual status reports. Meta's pages:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-pacing
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/portfolio-pacing
 *
 * CAMPAIGN_HELD_ENABLED (web and worker, worker first): exactly "true". On the worker the person's row keeps since when
 * (`held_at`, not the status `held`, which means "waiting for the A/B test"), and a drop gets its own reason. The person counts as sent
 * all the time, so no pass takes them again. On the web the campaign page shows how many. Off: nothing is marked or shown, and a
 * drop fails the person with Meta's own code, as before. Marks made while it was on still go with the next report.
 *
 * Only campaigns: flows, the inbox and the API keep their normal status.
 */
import { Prisma } from '@prisma/client';

import { campaignIdUsableSql } from '@/lib/analytics/usable-channels';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import type { MetaSendResult } from '@/lib/whatsapp/meta-api';
import { HELD_BUSINESS_DROPPED_CODE, HELD_TEMPLATE_DROPPED_CODE } from '@/lib/whatsapp/send-refusal-codes';

export function campaignHeldEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_HELD_ENABLED === 'true';
}

/** What a campaign keeps of Meta's answer. `heldAt` is part of the saved result of the send, so a repeated job says the same. */
export type CampaignSendResult = Omit<MetaSendResult, 'held'> & { heldAt?: string };

export function campaignSendResult({ held, ...answer }: MetaSendResult): CampaignSendResult {
  return held && campaignHeldEnabled() ? { ...answer, heldAt: new Date().toISOString() } : answer;
}

/** What a held person is stored with when Meta reports this code; null for any other, or with the switch off. */
export function heldDrop(code: number | null | undefined): { code: number; message: string } | null {
  if (!campaignHeldEnabled()) return null;
  if (code === -HELD_TEMPLATE_DROPPED_CODE)
    return { code: HELD_TEMPLATE_DROPPED_CODE, message: 'Not sent: Meta dropped this message because of poor reactions to the template (132015).' };
  if (code === -HELD_BUSINESS_DROPPED_CODE)
    return { code: HELD_BUSINESS_DROPPED_CODE, message: 'Not sent: Meta held this message and then dropped it because of the reactions to messages of this business (135000). Not retried in this campaign.' };
  return null;
}

/** How many messages of a campaign Meta holds now, and since when the first; null when it is not in this workspace, or on a channel the member may not use. */
export async function heldSummary(ctx: TenantContext, broadcastId: string): Promise<{ count: number; since: string | null } | null> {
  const [row] = await withTenant(ctx, (tx) => tx.$queryRaw<{ found: boolean; count: number; since: Date | null }[]>`
    SELECT ${campaignIdUsableSql(ctx.accountId, Prisma.sql`${broadcastId}::uuid`)} AS found,
      count(*)::int AS count, min(r.held_at) AS since
    FROM broadcast_recipients r
    WHERE r.account_id=${ctx.accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.held_at IS NOT NULL`);
  return row?.found ? { count: row.count, since: row.since?.toISOString() ?? null } : null;
}
