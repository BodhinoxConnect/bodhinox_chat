// ============================================================
// Choosing the numbers of a campaign and moving its waiting people to another one (backlog 74). Server only; what the columns
// mean is in several-numbers.
//
// A campaign may only use connected numbers of its main number's WhatsApp account (Meta's templates belong to that account) that
// the member may send from (lib/inbox/channel-access).
// ============================================================

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { campaignUsable } from '@/lib/analytics/usable-channels';
import { AuthError } from '@/lib/auth/errors';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { allowsNumber, type ChannelAccess } from '@/lib/inbox/channel-access';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';
import { ownDailyLimit } from './daily-limit';
import { campaignProductsProblem } from './campaign-products';
import { assertCampaignNumbers, campaignNumberAccess } from './number-access';
import { openSendIds } from './pause';
import { campaignMultiNumberEnabled, MAX_CAMPAIGN_NUMBERS, type NumberChoice } from './several-numbers-flag';
import { personNumberSql } from './several-numbers';

const id = z.string().uuid().transform((value) => value.toLowerCase());
export const numberChoiceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('split'), ids: z.array(id).min(2).max(MAX_CAMPAIGN_NUMBERS).refine((ids) => new Set(ids).size === ids.length) }).strict(),
  z.object({ mode: z.literal('own') }).strict(),
]);

const refuse = (message: string, code = 'campaign_input', status = 400): never => { throw new AuthError(message, status, code); };

/** Numbers that may send for a campaign whose main number is `mainId`, the main one first. Never one without a known WhatsApp account. */
async function usableNumbers(tx: TenantTransaction, accountId: string, access: ChannelAccess, mainId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT w.id::text AS id FROM whatsapp_config w
    JOIN whatsapp_config main ON main.account_id=w.account_id AND main.id=${mainId}::uuid AND main.waba_id=w.waba_id
    WHERE w.account_id=${accountId}::uuid AND w.status='connected' AND w.access_token<>'' AND w.health_error IS DISTINCT FROM 'token'
    ORDER BY (w.id=main.id) DESC, w.is_default DESC NULLS LAST, w.created_at, w.id`;
  return rows.map((row) => row.id).filter((number) => allowsNumber(access, number));
}

/** The checked numbers of a new campaign, the main one first: exactly the chosen ones, or for 'own' every one a person may get. */
export async function campaignNumbers(tx: TenantTransaction, scope: TenantContext, choice: NumberChoice, mainId: string | null): Promise<string[]> {
  if (!campaignMultiNumberEnabled()) refuse('Sending from several numbers is not available');
  if (!mainId) return refuse('Connect a WhatsApp number first', 'whatsapp_number_unavailable');
  const usable = await usableNumbers(tx, scope.accountId, await campaignNumberAccess(tx, scope), mainId);
  if (usable[0] !== mainId) refuse('This number is not connected, or you cannot send from it. Choose another number', 'whatsapp_number_unavailable');
  if (choice.mode === 'own') return usable;
  if (!choice.ids.includes(mainId)) refuse('The main number must be one of the chosen numbers');
  if (choice.ids.some((number) => !usable.includes(number)))
    refuse('Choose connected numbers of the same WhatsApp account that you can send from', 'whatsapp_number_unavailable');
  return usable.filter((number) => choice.ids.includes(number));
}

/**
 * SQL for the number of contact `c`. split: contacts ranked by a hash take the numbers in turn, so a contact on two CSV rows gets
 * one, and the hash is not the A/B test's, so versions and numbers stay independent. own: where their latest WhatsApp chat is,
 * else the main number (the first one).
 */
export function numberForContactSql(accountId: string, mode: NumberChoice['mode'], numbers: readonly string[], salt: string): Prisma.Sql {
  if (mode === 'split') return Prisma.sql`(${[...numbers]}::uuid[])[1 + ((dense_rank() OVER (ORDER BY md5(${salt}::text || ':number:' || c.id::text)) - 1) % ${numbers.length}::int)::int]`;
  // `channel`: without it idx_conversations_wa_contact_number is not used, and each person reads the workspace's chats.
  return Prisma.sql`COALESCE((SELECT v.whatsapp_config_id FROM conversations v WHERE v.account_id=${accountId}::uuid AND v.contact_id=c.id
    AND v.channel='whatsapp' AND v.whatsapp_config_id = ANY(${[...numbers]}::uuid[]) ORDER BY v.last_message_at DESC NULLS LAST, v.id LIMIT 1), ${numbers[0]}::uuid)`;
}

export interface NumberShare { id: string; people: number; ownLimit: { perDay: number; usedToday: number } | null }
/** How many of an audience (create-campaign audienceSource) each number gets, for the limits and the wizard. */
export async function numberShares(tx: TenantTransaction, accountId: string, mode: NumberChoice['mode'], numbers: readonly string[],
  people: number, audience: { from: Prisma.Sql; where: Prisma.Sql } | null, at: Date): Promise<NumberShare[]> {
  // They take turns (numberForContactSql), so the first ones get the people left over.
  let counts = new Map(numbers.map((number, i) => [number, Math.max(0, Math.ceil((people - i) / numbers.length))]));
  if (mode === 'own') {
    const rows = audience ? await tx.$queryRaw<{ id: string; n: number }[]>(Prisma.sql`SELECT id, count(*)::int AS n FROM (
      SELECT ${numberForContactSql(accountId, mode, numbers, '')}::text AS id FROM ${audience.from} WHERE ${audience.where}) x GROUP BY 1`) : [];
    counts = new Map(rows.map((row) => [row.id, row.n]));
  }
  const shares: NumberShare[] = [];
  for (const number of numbers) {
    const n = counts.get(number) ?? 0;
    if (n || mode === 'split') shares.push({ id: number, people: n, ownLimit: await ownDailyLimit(tx, accountId, number, at) });
  }
  return shares;
}

interface Campaign { status: string; number: string | null; number_mode: string | null; busy: boolean }

const campaignSql = (accountId: string, broadcastId: string) => Prisma.sql`
  SELECT status, whatsapp_config_id::text AS number, number_mode,
    -- The rule of lockBroadcastDelivery.
    COALESCE(delivery_locked_at >= now() - interval '30 minutes', false) AS busy
  FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND kind<>'api' AND channel IS DISTINCT FROM 'instagram'`;

/** Its people can still be moved: it goes on some time and its number is known. */
const movable = (campaign: Campaign) => ['scheduled', 'sending', 'paused'].includes(campaign.status) && !!campaign.number &&
  (campaignMultiNumberEnabled() || campaign.number_mode !== null);

export interface CampaignNumber {
  id: string; people: number; waiting: number;
  /** false: disconnected, or Meta refuses its access. */
  works: boolean;
}
export interface CampaignNumbersView {
  mode: string | null; numbers: CampaignNumber[]; targets: string[];
  /** The people on numbers this member may not use, together and without saying which numbers. */
  others?: { people: number; waiting: number };
  /** It is sending right now: a pass runs, or the next one is due (not long overdue). Not while it waits, is held or stopped part-way. */
  active: boolean;
}

/** The campaign page's numbers: who is sent to from which, and the numbers this member may move waiting people. Nothing in it: one number as always. */
export async function readCampaignNumbers(scope: TenantContext, broadcastId: string): Promise<CampaignNumbersView | null> {
  return withTenant(scope, async (tx) => {
    const [campaign] = await tx.$queryRaw<Campaign[]>(campaignSql(scope.accountId, broadcastId));
    if (!campaign || !(await campaignUsable(tx, scope.accountId, broadcastId))) return null;
    if (!movable(campaign) && !campaign.number_mode) return { mode: null, numbers: [], targets: [], active: false };
    const rows = await tx.$queryRaw<CampaignNumber[]>`
      SELECT w.id::text AS id, n.people, n.waiting,
        (w.status='connected' AND w.access_token<>'' AND w.health_error IS DISTINCT FROM 'token') AS works
      FROM (SELECT ${personNumberSql} AS id, count(*)::int AS people, (count(*) FILTER (WHERE r.status IN ('pending','held')))::int AS waiting
        FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
        WHERE r.account_id=${scope.accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid GROUP BY 1) n
      JOIN whatsapp_config w ON w.account_id=${scope.accountId}::uuid AND w.id=n.id
      ORDER BY n.people DESC, w.created_at, w.id`;
    const access = await campaignNumberAccess(tx, scope);
    const hidden = rows.filter((row) => !allowsNumber(access, row.id));
    const targets = movable(campaign) ? await usableNumbers(tx, scope.accountId, access, campaign.number!) : [];
    const [{ next }] = campaign.status !== 'sending' || campaign.busy ? [{ next: false }] : await tx.$queryRaw<{ next: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM jobs j WHERE j.tenant_id=${scope.accountId}::uuid AND j.type='broadcast.dispatch' AND j.payload->>'broadcastId'=${broadcastId}
        AND (j.status='running' OR (j.status='pending' AND j.run_at BETWEEN now() - interval '5 minutes' AND now() + interval '1 minute'))) AS next`;
    return { mode: campaign.number_mode, numbers: rows.filter((row) => !hidden.includes(row)), targets,
      ...(hidden.length ? { others: { people: hidden.reduce((sum, n) => sum + n.people, 0), waiting: hidden.reduce((sum, n) => sum + n.waiting, 0) } } : {}),
      active: campaign.status === 'sending' && (campaign.busy || next) };
  }, getWorkerPrisma());
}

/**
 * "Send the remaining people of this number from ...": gives the waiting people of `from` the number `to`. Only people nothing was
 * sent to, or whose message Meta clearly refused. Everybody with an open or unclear send stays with the old number and goes to
 * "Needs review", so nobody can get it twice. Nothing is sent here; the caller resumes the campaign.
 *
 * The campaign row is locked first, as each pass does when it takes the delivery lock: a pass either started before (refused here)
 * or reads the new numbers. A pass that ran on without its lock stops at the next person (daily-limit gate).
 */
export async function moveCampaignNumber(scope: TenantContext, broadcastId: string, from: string, to: string): Promise<{ moved: number; review: number }> {
  return withTenant(scope, async (tx) => {
    const { accountId } = scope;
    const [campaign] = await tx.$queryRaw<Campaign[]>(Prisma.sql`${campaignSql(accountId, broadcastId)} FOR UPDATE`);
    if (!campaign || (!campaignMultiNumberEnabled() && !campaign.number_mode)) return refuse('Broadcast unavailable', 'not_found', 404);
    if (!movable(campaign)) refuse('This campaign has nobody left to send to', 'conflict', 409);
    if (campaign.busy) refuse('This campaign is sending right now. Pause it, wait a minute and try again', 'campaign_busy', 409);
    await assertCampaignNumbers(tx, scope, [from]);
    if (from === to || !(await usableNumbers(tx, accountId, await campaignNumberAccess(tx, scope), campaign.number!)).includes(to))
      refuse('Choose another connected number of the same WhatsApp account that you can send from', 'whatsapp_number_unavailable');
    const waiting = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id::text AS id FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status IN ('pending','held')
        AND ${personNumberSql}=${from}::uuid ORDER BY r.id FOR UPDATE OF r`;
    if (!waiting.length) refuse('Nobody is waiting on this number', 'conflict', 409);
    const open = new Set(await openSendIds(tx, accountId, broadcastId));
    const review = waiting.filter((row) => open.has(row.id)).map((row) => row.id);
    // From now on the people decide. All who wait in a campaign with one number have that one, so all of them get `to` below.
    if (!campaign.number_mode)
      await tx.$executeRaw`UPDATE broadcasts SET number_mode='moved', updated_at=now() WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
    if (review.length) await tx.$executeRaw`
      UPDATE broadcast_recipients SET status='failed', error_code=NULL, error_message=${UNCERTAIN_SEND_MESSAGE}, outcome_uncertain_at=now()
      WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND id = ANY(${review}::uuid[])`;
    const moved = await tx.$executeRaw`
      UPDATE broadcast_recipients SET whatsapp_config_id=${to}::uuid
      WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status IN ('pending','held')
        AND COALESCE(whatsapp_config_id, ${campaign.number}::uuid)=${from}::uuid`;
    // Refused with everything undone: the products must be in the new number's catalogue too.
    if (await campaignProductsProblem(tx, accountId, broadcastId))
      refuse('The products of this campaign are not in the catalogue of that number. Choose another number', 'products_unavailable', 409);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${scope.userId ?? null}::uuid,'campaigns.number_moved',${broadcastId},
        ${JSON.stringify({ broadcast_id: broadcastId, from, to, moved, needs_review: review.length })}::jsonb)`;
    return { moved, review: review.length };
  }, getWorkerPrisma());
}
