// Campaigns that one of the workspace's own settings pauses. Server only.
//
//   marketing_off     S10b: marketing messages were switched off (contacts/marketing-off). The dispatcher meets it at the next person.
//   category_changed  S11: Meta moved the template to another category and the workspace asked to be stopped then
//                     (workspace_campaign_settings, ./campaign-settings). The template webhook queues the job; it pauses here.
//
// A pause sends nothing and loses nothing: everyone not sent to stays pending, scheduled_at stays, and only a member's Resume
// goes on. A campaign whose time is still ahead goes back to 'scheduled' then (./pause, unpauseBroadcast).
import { Prisma } from '@prisma/client';
import { MARKETING_OFF, refusalFor, type MarketingRefusal } from '@/lib/contacts/marketing-off';
import { whatsappConsentSettingsEnabled } from '@/lib/contacts/consent-status-flag';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification, MAX_NOTIFICATION_RECIPIENTS } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { pickTemplateRow } from '@/lib/whatsapp/template-body';
import { versionStillNeeded } from './ab-variants';
import { campaignCategoryPauseEnabled } from './category-pause-flag';
import { readPauseOnCategoryChange } from './campaign-settings';

export const CATEGORY_CHANGED_JOB = 'broadcast.category_changed';
export type WorkspacePauseReason = typeof MARKETING_OFF | 'category_changed';
export const isWorkspacePause = (reason: unknown): reason is WorkspacePauseReason => reason === MARKETING_OFF || reason === 'category_changed';

type TemplateCopy = { id: string; name: string; language: string | null; category: string };
/**
 * What the WhatsApp campaigns `b` that match send: their own template and each A/B version somebody may still get, with the
 * local row the sender would pick for it (undefined when none is stored).
 */
async function campaignTemplates(tx: TenantTransaction, accountId: string, match: Prisma.Sql): Promise<{ id: string; template: TemplateCopy | undefined }[]> {
  const uses = await tx.$queryRaw<{ id: string; name: string; language: string | null }[]>(Prisma.sql`
    SELECT b.id::text AS id, u.name, u.language FROM broadcasts b CROSS JOIN LATERAL (
      SELECT b.template_name AS name, b.template_language AS language
      UNION SELECT v.template_name, v.template_language FROM broadcast_variants v
        WHERE v.account_id=b.account_id AND v.broadcast_id=b.id AND ${versionStillNeeded}) u
    WHERE b.account_id=${accountId}::uuid AND b.channel='whatsapp' AND ${match}`);
  if (!uses.length) return [];
  const copies = await tx.$queryRaw<TemplateCopy[]>(Prisma.sql`SELECT id::text AS id, name, language, category FROM message_templates
    WHERE account_id=${accountId}::uuid AND name=ANY(${[...new Set(uses.map((use) => use.name))]}::text[])`);
  return uses.map((use) => ({ id: use.id, template: pickTemplateRow(copies.filter((copy) => copy.name === use.name), use.language) }));
}
/** Refused while marketing is off: a marketing template, or one without a local row (its category is not known). */
const stoppedByMarketingOff = ({ template }: { template: TemplateCopy | undefined }) => !template || template.category.toUpperCase() === 'MARKETING';
const withIds = (rows: { id: string }[]) => Prisma.sql`b.id=ANY(${[...new Set(rows.map((row) => row.id))]}::uuid[])`;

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
          body: `Marketing messages are switched off for this workspace. ${campaigns} paused. ${pending} Switch them on again (or sync a template that is not synced here yet), then resume.` }
      : { event: 'template_rejected' as const, title: 'Campaign paused: template category changed',
          body: `Meta changed the category of a template, which can change its price. ${campaigns} paused. ${pending} Check the template, then resume.` }),
    link: paused.length === 1 ? `/broadcasts/${paused[0].id}` : '/broadcasts',
    // One alert per pause.
    dedupeKey: `campaign-setting:${reason}:${paused[0].id}:${paused[0].paused_at.getTime()}`,
  });
  return paused.map((row) => row.id);
}

const marketingIsOff = async (tx: TenantTransaction, accountId: string): Promise<boolean> => whatsappConsentSettingsEnabled()
  && (await tx.$queryRaw<unknown[]>`SELECT 1 FROM consent_settings WHERE account_id=${accountId}::uuid AND NOT marketing_enabled`).length > 0;

/**
 * S10b: the dispatcher was about to send a marketing template while the workspace has them off. The other campaigns that are
 * sending one stop with it, so the workspace gets one alert. Another API campaign is left alone: its batches are refused anyway.
 * False, with nothing paused, when marketing was switched on again since: the caller queues the rest.
 */
export async function pauseForMarketingOff(accountId: string, broadcastId: string): Promise<boolean> {
  const paused = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const others = (await campaignTemplates(tx, accountId, Prisma.sql`b.status='sending' AND b.kind<>'api'`)).filter(stoppedByMarketingOff);
    if (!await marketingIsOff(tx, accountId)) return null;
    return pauseCampaigns(tx, accountId, MARKETING_OFF, Prisma.sql`b.status='sending' AND ${withIds([{ id: broadcastId }, ...others])}`);
  }, getWorkerPrisma());
  if (paused?.length) console.warn('[worker] broadcast paused: marketing messages are off', { broadcastId });
  return paused !== null;
}

/**
 * S11, the job of a completed category change: when the workspace asked for it, pause every campaign that is scheduled or
 * sending with this template. An API campaign takes people per request and is left alone, as a member's Pause leaves it.
 */
export async function pauseForCategoryChange(accountId: string, templateId: string): Promise<string[]> {
  if (!campaignCategoryPauseEnabled()) return [];
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    if (!await readPauseOnCategoryChange(tx, accountId)) return [];
    const running = Prisma.sql`b.status IN ('scheduled','sending') AND b.kind<>'api'`;
    const using = (await campaignTemplates(tx, accountId, running)).filter(({ template }) => template?.id === templateId);
    return using.length ? pauseCampaigns(tx, accountId, 'category_changed', Prisma.sql`${running} AND ${withIds(using)}`) : [];
  }, getWorkerPrisma());
}

/** S10b: why starting this campaign now would only pause it again (marketing messages are off), or null. */
export async function campaignMarketingOff(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<MarketingRefusal | null> {
  if (!await marketingIsOff(tx, accountId)) return null;
  const stopped = (await campaignTemplates(tx, accountId, Prisma.sql`b.id=${broadcastId}::uuid`)).filter(stoppedByMarketingOff);
  return stopped.length ? refusalFor(stopped.every(({ template }) => template) ? stopped[0].template : null) : null;
}
