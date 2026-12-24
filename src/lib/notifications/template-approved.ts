/**
 * A template was approved (v1.3-b): start the campaigns waiting for it, then tell owners, admins and those
 * campaigns' creators, with a link to the campaign or to the wizard filled with the template ("Send now").
 *
 * Called by the template status webhook and by the template sync (manual and daily), the backstop when the
 * webhook field is not subscribed. Does nothing at all while TEMPLATE_APPROVAL_AUTOSEND_ENABLED is off.
 * Release and alert are separate transactions, so a failed alert never undoes a started campaign.
 * Text is fixed English plus names a member chose; logs carry template ids only.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification, MAX_NOTIFICATION_RECIPIENTS, type CreateNotificationResult } from '@/lib/inbox/notify';
import { releaseAwaitingCampaigns, type ReleaseOutcome } from '@/lib/broadcasts/awaiting-template';
import { templateApprovalAutosendEnabled } from '@/lib/broadcasts/template-autosend-flag';
import { workspaceAdmins } from './emit';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Templates handled per call; a larger first sync leaves the rest to the next one. */
const MAX_TEMPLATES = 50;
/** Statuses an approval alert may follow: a review outcome, not a first import or the end of a pause. */
const IN_REVIEW = ['PENDING', 'IN_APPEAL', 'REJECTED'];

/** Never throws. `recentOnly` (the sync, which lists every template) keeps those with a waiting campaign or a recent approval. */
export async function handleTemplatesApproved(
  accountId: string,
  templateIds: string[],
  options: { recentOnly?: boolean } = {},
): Promise<void> {
  if (!templateApprovalAutosendEnabled()) return;
  let ids = [...new Set(templateIds)].filter((id) => UUID.test(id));
  if (!UUID.test(accountId) || !ids.length) return;
  const scope = { accountId, role: 'owner' } as const;
  if (options.recentOnly) {
    try {
      // Templates with a waiting campaign first, so the cap never leaves one behind.
      const rows = await withTenant(scope, (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM (
          SELECT t.id::text AS id,
            EXISTS (SELECT 1 FROM broadcasts b WHERE b.account_id=t.account_id AND b.status='paused'
              AND b.pause_reason='awaiting_template' AND b.template_name=t.name
              AND COALESCE(b.template_language,'en_US')=COALESCE(t.language,'en_US')) AS awaited,
            -- When the current approval began: a later quality change adds another APPROVED row.
            (SELECT min(e.created_at) FROM template_status_events e WHERE e.account_id=t.account_id AND e.template_id=t.id
              AND e.status='APPROVED' AND e.created_at > COALESCE((SELECT max(o.created_at) FROM template_status_events o
                WHERE o.account_id=t.account_id AND o.template_id=t.id AND o.status<>'APPROVED'), '-infinity'))
              > now() - interval '48 hours' AS recent
          FROM message_templates t WHERE t.account_id=${accountId}::uuid AND t.id=ANY(${ids}::uuid[])) x
        WHERE awaited OR recent ORDER BY awaited DESC, id LIMIT ${MAX_TEMPLATES}::int`, getWorkerPrisma());
      ids = rows.map((row) => row.id);
    } catch {
      console.error('[template-approved] lookup failed');
      return;
    }
  }
  for (const templateId of ids.slice(0, MAX_TEMPLATES)) {
    let outcome: ReleaseOutcome;
    try {
      outcome = await withTenant(scope, (tx) => releaseAwaitingCampaigns(tx, accountId, templateId), getWorkerPrisma());
    } catch {
      // No alert either: the next sync releases the campaigns and tells about both.
      console.error('[template-approved] release failed', { templateId });
      continue;
    }
    try {
      await withTenant(scope, (tx) => notifyTemplateApproved(tx, accountId, templateId, outcome), getWorkerPrisma());
    } catch {
      console.error('[template-approved] alert failed', { templateId });
    }
  }
}

function describe(templateId: string, outcome: ReleaseOutcome): { body: string; link: string } {
  const { released, refused, held } = outcome;
  const parts: string[] = [];
  if (released.length === 1) parts.push(`Campaign "${(released[0].name ?? '').trim().slice(0, 120) || 'Untitled'}" was waiting for it and is sending now.`);
  else if (released.length) parts.push(`${released.length} campaigns were waiting for it and are sending now.`);
  if (refused.length) parts.push(`${refused.length} could not be sent because the template changed during review or the offer has ended; duplicate ${refused.length === 1 ? 'it' : 'them'} to send.`);
  if (held.length) parts.push(`${held.length} ${held.length === 1 ? 'is' : 'are'} on hold; open Campaigns to start ${held.length === 1 ? 'it' : 'them'}.`);
  if (!parts.length) return { body: 'It is ready to use. Open it to send a campaign now.', link: `/broadcasts/new?templateId=${templateId}` };
  return { body: parts.join(' '), link: released.length ? `/broadcasts/${released[0].id}` : '/broadcasts' };
}

/**
 * The alert. Without campaigns: only for an approval that ended a review in the last 48 hours. A campaign that
 * started or was refused does so once, so it carries its own key and is told even after an "on hold" alert;
 * everything else is told once per approval (keyed by the first APPROVED event of the current run).
 */
export async function notifyTemplateApproved(
  tx: TenantTransaction,
  accountId: string,
  templateId: string,
  outcome: ReleaseOutcome,
): Promise<CreateNotificationResult> {
  const none: CreateNotificationResult = { inApp: [], emailQueued: [] };
  const [template] = await tx.$queryRaw<{ name: string | null; status: string | null }[]>`
    SELECT name, status FROM message_templates WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid`;
  if (template?.status !== 'APPROVED') return none;
  const [before] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM template_status_events
    WHERE account_id=${accountId}::uuid AND template_id=${templateId}::uuid AND status<>'APPROVED'
    ORDER BY created_at DESC, id DESC LIMIT 1`;
  const [run] = await tx.$queryRaw<{ id: string; created_at: Date; recent: boolean }[]>`
    SELECT e.id::text AS id, e.created_at, e.created_at > now() - interval '48 hours' AS recent FROM template_status_events e
    WHERE e.account_id=${accountId}::uuid AND e.template_id=${templateId}::uuid AND e.status='APPROVED'
      AND e.created_at > COALESCE((SELECT max(o.created_at) FROM template_status_events o
        WHERE o.account_id=${accountId}::uuid AND o.template_id=${templateId}::uuid AND o.status<>'APPROVED'), '-infinity')
    ORDER BY e.created_at, e.id LIMIT 1`;
  const campaigns = [...outcome.released, ...outcome.refused, ...outcome.held];
  const reviewed = run?.recent === true && Boolean(before) && IN_REVIEW.includes(before.status);
  if (!campaigns.length) {
    if (!reviewed) return none;
    // The alert about this approval's campaigns already said it was approved (email-only members have no inbox row).
    const told = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM (SELECT account_id, dedupe_key, created_at FROM notifications
        UNION ALL SELECT account_id, dedupe_key, created_at FROM notification_email_queue) n
      WHERE n.account_id=${accountId}::uuid AND n.created_at >= ${run.created_at}::timestamptz
        AND (n.dedupe_key LIKE ${`template-approved:${templateId}:released:%`} OR n.dedupe_key LIKE ${`template-approved:${templateId}:refused:%`})
      LIMIT 1`;
    if (told.length) return none;
  }
  const creators = campaigns.flatMap((c) => (c.userId ? [c.userId] : []));
  const name = template.name?.trim().slice(0, 120) || 'A message template';
  const { body, link } = describe(templateId, outcome);
  const event = outcome.released.length ? `released:${outcome.released[0].id}`
    : outcome.refused.length ? `refused:${outcome.refused[0].id}`
    : run?.id ?? `release:${campaigns[0]?.id}`;
  return createNotification(tx, {
    accountId,
    userIds: [...new Set([...await workspaceAdmins(tx, accountId), ...creators])].slice(0, MAX_NOTIFICATION_RECIPIENTS),
    event: 'template_approved',
    title: `Template "${name}" was approved`,
    body,
    link,
    dedupeKey: `template-approved:${templateId}:${event}`,
  });
}
