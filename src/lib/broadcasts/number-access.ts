// Campaign sending follows the member's channel access (lib/inbox/channel-access): one check for every campaign route that sends
// from a number or reads its figures. Server only. Without a member (public API, worker) nothing is limited.
import { AuthError, INSTAGRAM_NOT_ALLOWED, NUMBER_NOT_ALLOWED } from '@/lib/auth/errors';
import { memberAreaRole } from '@/lib/auth/custom-roles';
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { ALL_CHANNELS, allowsNumber, loadChannelAccess, type ChannelAccess } from '@/lib/inbox/channel-access';
import { getT } from '@/lib/i18n/translate';
import { DONE_SINCE_SKIP_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { pickDefaultNumber } from '@/lib/whatsapp/sender-config';
import { numbersInUse } from './several-numbers';

const t = getT('Campaigns.actions.errors');

/**
 * The numbers this member may send from. A custom role counts with its level in Chats, as everywhere (SESSION_ROLE_SQL): with
 * Manage there is no limit, below it the member's list of channels decides, and so it does without any access to Chats.
 */
export async function campaignNumberAccess(tx: TenantTransaction, scope: TenantContext): Promise<ChannelAccess> {
  if (!scope.userId || scope.role === 'owner') return ALL_CHANNELS;
  const role = (await memberAreaRole(tx, scope.accountId, scope.userId, 'chats')) ?? 'viewer';
  return loadChannelAccess(tx, { ...scope, role });
}

/** The numbers this member may send from, for a job that must keep to them; null without a limit. */
export async function limitedCampaignNumbers(tx: TenantTransaction, scope: TenantContext): Promise<string[] | null> {
  const access = await campaignNumberAccess(tx, scope);
  return access.restricted ? [...access.whatsapp] : null;
}

/** The Instagram accounts this member may send from; null without a limit. */
export async function limitedInstagramAccounts(tx: TenantTransaction, scope: TenantContext): Promise<string[] | null> {
  const access = await campaignNumberAccess(tx, scope);
  return access.restricted ? [...access.instagram] : null;
}

/** The number a campaign without one of its own goes out from, as when sending; null when there is none, or it is not clear which. */
export async function defaultNumberId(tx: TenantTransaction, accountId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string; is_default: boolean | null; created_at: Date | null; removed: boolean }[]>`
    SELECT id::text AS id, is_default, created_at, (status='disconnected' AND access_token='') AS removed
    FROM whatsapp_config WHERE account_id=${accountId}::uuid`;
  return pickDefaultNumber(rows)?.id ?? null;
}

/** 403 unless the member may send from every one of these numbers. Null is the workspace's default number, as when sending. */
export async function assertCampaignNumbers(tx: TenantTransaction, scope: TenantContext, numbers: readonly (string | null)[]): Promise<void> {
  const access = await campaignNumberAccess(tx, scope);
  if (!access.restricted) return;
  let ids = numbers;
  if (numbers.includes(null)) {
    const standard = await defaultNumberId(tx, scope.accountId);
    ids = numbers.map((id) => id ?? standard);
  }
  if (ids.some((id) => !id || !allowsNumber(access, id))) throw new AuthError(t(NUMBER_NOT_ALLOWED), 403, NUMBER_NOT_ALLOWED);
}

/**
 * The same for a stored campaign that starts, goes on or moves: every number its people in these statuses have, else its own.
 * `numbers` replaces the look-up. An Instagram campaign sends from the account of each person's chat. An SMS campaign has none.
 */
export async function assertStoredCampaignNumbers(tx: TenantTransaction, scope: TenantContext, broadcastId: string,
  { statuses = ['pending', 'held'], numbers }: { statuses?: readonly string[]; numbers?: readonly string[] } = {}): Promise<void> {
  const [campaign] = await tx.$queryRaw<{ channel: string; number: string | null }[]>`
    SELECT channel, whatsapp_config_id::text AS number FROM broadcasts WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid`;
  if (!campaign) return;
  if (campaign.channel === 'instagram') {
    const accounts = await limitedInstagramAccounts(tx, scope);
    // The people deliverInstagramBroadcast takes up.
    const [other] = !accounts ? [] : await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM broadcast_recipients r JOIN conversations c ON c.account_id=r.account_id AND c.id=r.conversation_id
      WHERE r.account_id=${scope.accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status = ANY(${[...statuses]}::text[])
        AND r.outcome_uncertain_at IS NULL AND COALESCE(r.error_code, 0) <> ALL(${[...DONE_SINCE_SKIP_CODES]}::int[])
        AND (c.instagram_account_id = ANY(${accounts}::uuid[])) IS NOT TRUE LIMIT 1`;
    if (other) throw new AuthError(t(INSTAGRAM_NOT_ALLOWED), 403, INSTAGRAM_NOT_ALLOWED);
    return;
  }
  if (campaign.channel !== 'whatsapp') return;
  await assertCampaignNumbers(tx, scope, numbers
    ?? (await numbersInUse(tx, scope.accountId, broadcastId, statuses))?.map((n) => n.id) ?? [campaign.number]);
}
