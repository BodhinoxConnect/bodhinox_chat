// ============================================================
// Campaigns waiting for Meta to approve their template (v1.3-b).
//
// Such a campaign is stored 'paused' with pause_reason 'awaiting_template' and
// no dispatch job, so no worker path can send it. Release is one conditional
// UPDATE plus the initial job and an audit row in one transaction: a second
// webhook, a sync or a Resume racing it waits on the row lock and then matches
// nothing, so the campaign starts exactly once. Recipients keep their outbound
// intents as in any campaign.
//
// The send window (quiet hours) and a number that disconnects later are left to
// the dispatcher, which already requeues or holds for them. The switch is
// checked by the callers: a campaign created while it was on stays releasable.
// ============================================================

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getEntitlements } from '@/lib/billing/entitlements';
import { assertMessageTemplate } from '@/lib/whatsapp/template-row-guard';
import { CAMPAIGN_SEND_EXTRAS_KEY, campaignVariableKeys, parseCampaignSendExtras, templateSendRefusal } from '@/lib/whatsapp/template-send-params';
import type { MessageTemplate } from '@/types';
import { assertCampaignSample } from './campaign-sample';
import { numbersInUse } from './several-numbers';
import { trackedButtonIndex } from './tracking';

export interface AwaitingCampaign {
  id: string;
  name: string | null;
  /** The member who created it. */
  userId: string | null;
}

export interface ReleaseOutcome {
  /** Now sending. */
  released: AwaitingCampaign[];
  /** The approved template no longer fits the campaign, or its offer has ended: moved to 'template_changed', never sent. */
  refused: AwaitingCampaign[];
  /** Still waiting, for `holdReason`; the daily template sync and Resume try again. */
  held: AwaitingCampaign[];
  holdReason: 'workspace_held' | 'plan' | 'number' | null;
}

const empty = (): ReleaseOutcome => ({ released: [], refused: [], held: [], holdReason: null });
/** At most this many campaigns start per template and call; the next sync or Resume takes the rest. */
export const MAX_RELEASE_PER_TEMPLATE = 50;

/** The template still has the variables the campaign's values were frozen for, and the category it was set up with. */
export function templateStillMatches(
  template: Parameters<typeof campaignVariableKeys>[0] & { category?: string | null },
  campaign: { template_variables: unknown; awaiting_template_category: string | null },
): boolean {
  if (campaign.awaiting_template_category !== null && campaign.awaiting_template_category !== template.category) return false;
  const mapped = Object.keys((campaign.template_variables ?? {}) as object).filter((key) => key !== CAMPAIGN_SEND_EXTRAS_KEY);
  const keys = new Set(campaignVariableKeys(template));
  return mapped.length === keys.size && mapped.every((key) => keys.has(key));
}

/** The header media a released campaign sends: the link the member chose, else the approved template's own. */
const releaseHeaderMedia = (template: MessageTemplate, campaign: { awaiting_header_media_url: string | null }): string | undefined =>
  campaign.awaiting_header_media_url ?? (template.header_media_url?.trim() || undefined);

/**
 * createCampaign's structural checks, repeated: the template may have been edited and resubmitted while the campaign
 * waited (a media header, a link button), and a limited-time offer may have ended. False: every send would fail.
 */
export function campaignStillSendable(
  template: MessageTemplate,
  campaign: { template_variables: unknown; tracked_url: string | null; awaiting_header_media_url: string | null; awaiting_header_type: string | null },
  now = Date.now(),
): boolean {
  // The link a member chose, and what they saw, fit the header type they set the campaign up with.
  if (campaign.awaiting_header_type !== null && campaign.awaiting_header_type !== (template.header_type || 'none')) return false;
  if ((trackedButtonIndex(template) >= 0) !== (campaign.tracked_url !== null)) return false;
  const extras = parseCampaignSendExtras((campaign.template_variables as Record<string, unknown> | null)?.[CAMPAIGN_SEND_EXTRAS_KEY], now);
  if (!extras.ok) return false;
  try {
    assertCampaignSample(template, extras.value, releaseHeaderMedia(template, campaign));
    return true;
  } catch {
    return false;
  }
}

async function audit(tx: TenantTransaction, accountId: string, userId: string | null, action: string, broadcastId: string, extra: Record<string, string>) {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,${userId}::uuid,${action},${broadcastId},${JSON.stringify({ broadcast_id: broadcastId, ...extra })}::jsonb)`;
}

/**
 * Start this workspace's campaigns that wait for one template, once its stored status is APPROVED.
 * Runs in the caller's tenant transaction. Anything else (still in review, rejected) changes nothing.
 */
export async function releaseAwaitingCampaigns(
  tx: TenantTransaction,
  accountId: string,
  templateId: string,
  options: { broadcastId?: string; actorUserId?: string | null } = {},
): Promise<ReleaseOutcome> {
  const outcome = empty();
  // createCampaign takes the same lock, so an approval cannot slip between its check and its insert.
  const [row] = await tx.$queryRaw<unknown[]>`
    SELECT * FROM message_templates WHERE account_id=${accountId}::uuid AND id=${templateId}::uuid FOR SHARE`;
  if (!row) return outcome;
  const template = assertMessageTemplate(row, 'campaign release');
  if (template.status !== 'APPROVED') return outcome;

  const only = options.broadcastId ?? null;
  const waiting = await tx.$queryRaw<{
    id: string; name: string | null; user_id: string | null; template_variables: unknown;
    awaiting_template_category: string | null; awaiting_header_media_url: string | null; whatsapp_config_id: string | null;
    tracked_url: string | null; awaiting_header_type: string | null;
  }[]>`
    SELECT id::text AS id, name, user_id::text AS user_id, template_variables, awaiting_template_category,
      awaiting_header_media_url, whatsapp_config_id::text AS whatsapp_config_id, tracked_url, awaiting_header_type
    FROM broadcasts
    WHERE account_id=${accountId}::uuid AND status='paused' AND pause_reason='awaiting_template'
      AND channel='whatsapp' AND kind<>'api' AND template_name=${template.name}
      AND COALESCE(template_language,'en_US')=COALESCE(${template.language ?? null}::text,'en_US')
      AND (${only}::uuid IS NULL OR id=${only}::uuid)
    ORDER BY created_at, id LIMIT ${MAX_RELEASE_PER_TEMPLATE}::int FOR UPDATE`;
  if (!waiting.length) return outcome;
  const campaigns = waiting.map((c) => ({ ...c, summary: { id: c.id, name: c.name, userId: c.user_id } }));

  // The same holds as the dispatcher (broadcastDispatchable): suspended, admin-suspended or closing, or no campaigns on the plan.
  const [hold] = await tx.$queryRaw<{ held: boolean }[]>`
    SELECT (EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id=${accountId}::uuid AND s.status='suspended')
      OR EXISTS (SELECT 1 FROM account_lifecycle l WHERE l.account_id=${accountId}::uuid AND l.status IN ('admin_suspended','closing'))) AS held`;
  if (hold?.held === true) return { ...outcome, held: campaigns.map((c) => c.summary), holdReason: 'workspace_held' };
  if ((await getEntitlements(tx, accountId)).features.broadcasts !== true)
    return { ...outcome, held: campaigns.map((c) => c.summary), holdReason: 'plan' };

  const actor = options.actorUserId ?? null;
  for (const campaign of campaigns) {
    if (templateSendRefusal(template, 'campaign') !== null || !templateStillMatches(template, campaign)
      || !campaignStillSendable(template, campaign)) {
      const moved = await tx.$queryRaw<{ id: string }[]>`
        UPDATE broadcasts SET pause_reason='template_changed', updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${campaign.id}::uuid AND status='paused' AND pause_reason='awaiting_template'
        RETURNING id`;
      if (!moved.length) continue;
      await audit(tx, accountId, actor, 'campaigns.release_refused', campaign.id, { reason: 'template_changed' });
      outcome.refused.push(campaign.summary);
      continue;
    }
    // Every number somebody waits on (backlog 74).
    const numbers = (await numbersInUse(tx, accountId, campaign.id, ['pending', 'held']))?.map((n) => n.id) ?? (campaign.whatsapp_config_id ? [campaign.whatsapp_config_id] : []);
    if (numbers.length) {
      const connected = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM whatsapp_config
        WHERE account_id=${accountId}::uuid AND id = ANY(${numbers}::uuid[]) AND status='connected'`;
      if (connected.length < numbers.length) {
        outcome.held.push(campaign.summary);
        outcome.holdReason = 'number';
        continue;
      }
    }
    const headerMediaUrl = releaseHeaderMedia(template, campaign);
    const started = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET status='sending', paused_at=NULL, pause_reason=NULL, awaiting_template_category=NULL,
        awaiting_header_media_url=NULL, awaiting_header_type=NULL,
        header_media_url=${headerMediaUrl && headerMediaUrl.length <= 2048 ? headerMediaUrl : null}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${campaign.id}::uuid AND status='paused' AND pause_reason='awaiting_template'
      RETURNING id`;
    if (!started.length) continue;
    // The same initial job createCampaign writes for a campaign that starts now.
    const payload = { broadcastId: campaign.id, scope: 'pending', ...(headerMediaUrl ? { headerMediaUrl } : {}) };
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      VALUES('broadcast.dispatch',${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${`broadcast:${campaign.id}:initial`},now())`;
    await audit(tx, accountId, actor, 'campaigns.released_on_approval', campaign.id, { template_id: templateId });
    outcome.released.push(campaign.summary);
  }
  return outcome;
}

/**
 * Resume on one waiting campaign: the same release, for that campaign only. `templateStatus` is its
 * template's stored status (null when the template or the campaign is gone from this workspace).
 */
export async function releaseAwaitingCampaignNow(
  scope: TenantContext,
  broadcastId: string,
): Promise<{ outcome: ReleaseOutcome; templateStatus: string | null }> {
  return withTenant(scope, async (tx) => {
    const [template] = await tx.$queryRaw<{ id: string; status: string | null }[]>`
      SELECT t.id::text AS id, t.status FROM broadcasts b
      JOIN message_templates t ON t.account_id=b.account_id AND t.name=b.template_name
        AND COALESCE(t.language,'en_US')=COALESCE(b.template_language,'en_US')
      WHERE b.account_id=${scope.accountId}::uuid AND b.id=${broadcastId}::uuid
      ORDER BY t.updated_at DESC NULLS LAST LIMIT 1`;
    if (!template || template.status !== 'APPROVED') return { outcome: empty(), templateStatus: template?.status ?? null };
    const outcome = await releaseAwaitingCampaigns(tx, scope.accountId, template.id, { broadcastId, actorUserId: scope.userId ?? null });
    return { outcome, templateStatus: template.status };
  }, getWorkerPrisma());
}
