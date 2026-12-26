// Campaigns that one of the workspace's own settings pauses. Server only.
//
//   marketing_off     S10b: marketing messages were switched off (contacts/marketing-off). The dispatcher meets it at the next person.
//   category_changed  S11: Meta moved the template to another category and the workspace asked to be stopped then
//                     (workspace_campaign_settings, ./campaign-settings). The template webhook queues the job; it pauses here.
//
// A pause sends nothing and loses nothing: everyone not sent to stays pending, scheduled_at stays, and only a member's Resume
// goes on. A campaign whose time is still ahead goes back to 'scheduled' then (./pause, unpauseBroadcast).
import { Prisma } from '@prisma/client';
import { MARKETING_OFF } from '@/lib/contacts/marketing-off';
import { whatsappConsentSettingsEnabled } from '@/lib/contacts/consent-status-flag';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification, MAX_NOTIFICATION_RECIPIENTS } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { versionStillNeeded } from './ab-variants';
import { campaignCategoryPauseEnabled } from './category-pause-flag';
import { readPauseOnCategoryChange } from './campaign-settings';

export const CATEGORY_CHANGED_JOB = 'broadcast.category_changed';
export type WorkspacePauseReason = typeof MARKETING_OFF | 'category_changed';

/** Whether a campaign of this reason kept its place in the schedule and its header link when it was paused. */
export const isWorkspacePause = (reason: unknown): reason is WorkspacePauseReason => reason === MARKETING_OFF || reason === 'category_changed';

/** Template `t` is what campaign `b` sends, as its own template or as an A/B version somebody may still get. */
const SENDS_TEMPLATE = Prisma.sql`((t.name=b.template_name AND COALESCE(t.language,'en_US')=COALESCE(b.template_language,'en_US'))
  OR EXISTS (SELECT 1 FROM broadcast_variants v WHERE v.account_id=b.account_id AND v.broadcast_id=b.id AND v.template_name=t.name
    AND COALESCE(v.template_language,'en_US')=COALESCE(t.language,'en_US') AND ${versionStillNeeded}))`;

/** Pauses the campaigns `b` that match, with an audit row each and one alert to their creators, owners and admins. */
async function pauseCampaigns(tx: TenantTransaction, accountId: string, reason: WorkspacePauseReason, match: Prisma.Sql): Promise<string[]> {
  const paused = await tx.$queryRaw<{ id: string; name: string | null; user_id: string; paused_at: Date }[]>(Prisma.sql`
    UPDATE broadcasts b SET status='paused', paused_at=now(), pause_reason=${reason}, updated_at=now()
    WHERE b.account_id=${accountId}::uuid AND ${match}
    RETURNING b.id::text AS id, b.name, b.user_id::text AS user_id, b.paused_at`);
  if (!paused.length) return [];
  for (const row of paused)
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,NULL,'campaigns.paused_by_setting',${row.id},${JSON.stringify({ broadcast_id: row.id, reason })}::jsonb)`;
  const campaigns = paused.length === 1 ? `"${paused[0].name?.trim().slice(0, 120) || 'Your campaign'}"` : `${paused.length} campaigns`;
  const pending = 'The people not sent to yet stay pending.';
  await createNotification(tx, {
    accountId,
    userIds: [...new Set([...await workspaceAdmins(tx, accountId), ...paused.map((row) => row.user_id)])].slice(0, MAX_NOTIFICATION_RECIPIENTS),
    ...(reason === MARKETING_OFF
      ? { event: 'usage_limit' as const, title: 'Campaign paused: marketing messages are off',
          body: `Marketing messages are switched off for this workspace. ${campaigns} paused. ${pending} Switch them on again, then resume.` }
      : { event: 'template_rejected' as const, title: 'Campaign paused: template category changed',
          body: `Meta changed the category of a template, which can change its price. ${campaigns} paused. ${pending} Check the template, then resume.` }),
    link: paused.length === 1 ? `/broadcasts/${paused[0].id}` : '/broadcasts',
    // One alert per pause.
    dedupeKey: `campaign-setting:${reason}:${paused[0].id}:${paused[0].paused_at.getTime()}`,
  });
  return paused.map((row) => row.id);
}

/** S10b: the dispatcher was about to send a marketing template while the workspace has them off. */
export async function pauseForMarketingOff(accountId: string, broadcastId: string): Promise<void> {
  const paused = await withTenant({ accountId, role: 'owner' }, (tx) => pauseCampaigns(tx, accountId, MARKETING_OFF,
    Prisma.sql`b.id=${broadcastId}::uuid AND b.status='sending'`), getWorkerPrisma());
  if (paused.length) console.warn('[worker] broadcast paused: marketing messages are off', { broadcastId });
}

/**
 * S11, the job of a completed category change: when the workspace asked for it, pause every campaign that is scheduled or
 * sending with this template. An API campaign takes people per request and is left alone, as a member's Pause leaves it.
 */
export async function pauseForCategoryChange(accountId: string, templateId: string): Promise<string[]> {
  if (!campaignCategoryPauseEnabled()) return [];
  return withTenant({ accountId, role: 'owner' }, async (tx) => await readPauseOnCategoryChange(tx, accountId)
    ? pauseCampaigns(tx, accountId, 'category_changed', Prisma.sql`b.status IN ('scheduled','sending') AND b.kind<>'api' AND b.channel='whatsapp'
        AND EXISTS (SELECT 1 FROM message_templates t WHERE t.account_id=b.account_id AND t.id=${templateId}::uuid AND ${SENDS_TEMPLATE})`)
    : [], getWorkerPrisma());
}

/** S10b: whether starting this campaign now would only pause it again, because it sends a marketing template and those are off. */
export async function campaignMarketingOff(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<boolean> {
  if (!whatsappConsentSettingsEnabled()) return false;
  const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`
    SELECT 1 FROM broadcasts b
    JOIN consent_settings c ON c.account_id=b.account_id AND NOT c.marketing_enabled
    JOIN message_templates t ON t.account_id=b.account_id AND upper(t.category)='MARKETING' AND ${SENDS_TEMPLATE}
    WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND b.channel='whatsapp' LIMIT 1`);
  return rows.length > 0;
}
