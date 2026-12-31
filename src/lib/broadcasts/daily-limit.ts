// ============================================================
// A number's own daily limit of campaign messages (backlog 79), and the one check before every campaign send.
//
// The dispatch pass gets a CampaignControl when the switch is on, its number has a limit, or each person has their own time
// (backlog 92; deliverBroadcast `control`):
//   gate  one read per person right before the send: campaign still sending, inside its hours, number connected, person not
//         opted out or blocked, and their own time has come and is not over. In a month after the one the campaign was made in, also the plan's message room, once.
//   take  one place of the day, taken in one statement that reads the limit itself, so two workers or two campaigns cannot
//         both take the last one. A place is never given back: a refused, unclear or repeated send stays counted, so the
//         limit can stop early, never late. Nothing is counted for a campaign that only has a time per person.
// The day is the calendar day of the workspace's time zone, stored as a date: a day of 23 or 25 hours is one day.
//
// At the limit the campaign stays 'sending' and waits (broadcasts.waiting_until); one job goes on the next day. Every other
// job of that campaign waits too (broadcastWindowWait in send-window.ts).
// ============================================================

import { workspaceTimezone } from '@/lib/analytics/range';
import { AuthError } from '@/lib/auth/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { requireCampaignSendRoom } from '@/lib/billing/limits';
import { BILLING_TIME_ZONE } from '@/lib/billing/usage';
import { sendSuppression } from '@/lib/contacts/consent';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { allowsNumber } from '@/lib/inbox/channel-access';
import { createNotification } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import type { ResumeScope } from '@/lib/whatsapp/broadcast-resume';
import { parseMessagingLimit } from '@/lib/whatsapp/phone-health';
import { campaignDailyLimitEnabled, type NumberDailyLimit } from './daily-limit-flag';
import { notBefore, zoneKeySql, type TimedCampaign } from './local-time';
import { insideWindow, localDay, nextDayStart, windowFromRow } from './send-window';
import { assertCampaignNumbers, campaignNumberAccess } from './number-access';
import { numbersInUse, numbersToRetry, personNumberSql } from './several-numbers';

/**
 * 'stop': the pass ends as after a Pause. 'plan_limit': the campaign pauses. `skip`: this person fails with the reason.
 * `hold`: this person is left as they are until then.
 */
export type GateVerdict = 'go' | 'stop' | 'plan_limit' | { skip: string } | { hold: Date };
export interface CampaignControl {
  /** `whatsappConfigId`: the person's number (backlog 74); left out, the campaign's. */
  gate: (recipientRowId: string, whatsappConfigId?: string) => Promise<GateVerdict>;
  /** False when the number has no place left today. */
  take: (whatsappConfigId?: string) => Promise<boolean>;
}

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** One pass's checks; null when the switch is off, the number has no limit and people have no own times, and then nothing changes. */
export async function campaignControl(input: {
  accountId: string; broadcastId: string; whatsappConfigId: string;
  /** People a "Retry failed" pass will try, for the plan's room in a new month; 0 for a pass of pending people. */
  retrying: number;
  timed?: TimedCampaign | null;
  /** The numbers of a campaign with several (backlog 74). It is then always checked, so nobody is sent to from a number they were moved away from. */
  several?: string[] | null;
}): Promise<CampaignControl | null> {
  const { accountId, broadcastId, timed, several } = input;
  const { counted, timeZone } = await worker(accountId, async (tx) => {
    const counted = new Set<string>();
    for (const id of several ?? [input.whatsappConfigId])
      if (campaignDailyLimitEnabled() || (await numberLimit(tx, accountId, id)) !== null) counted.add(id);
    return { counted, timeZone: counted.size ? await workspaceTimezone(tx, accountId) : null };
  });
  if (timeZone === null && !timed && !several) return null;
  let roomFor: string | null = null;
  const countedFrom = new Map<string, string>();
  return {
    gate: async (recipientRowId, whatsappConfigId = input.whatsappConfigId) => {
      const row = await worker(accountId, (tx) => readGate(tx, accountId, recipientRowId, whatsappConfigId, !!several));
      // A disconnected number holds the campaign, as planBroadcastResume does.
      // Moved to another number since the pass was planned, or its campaign got several: the next pass has the right one.
      if (!row || row.status !== 'sending' || !row.connected || !row.same_number) return 'stop';
      const window = windowFromRow(row);
      if (window && !insideWindow(new Date(), window)) return 'stop';
      if (!row.has_contact) return { skip: 'No valid phone number or WhatsApp user ID on contact' };
      const suppressed = sendSuppression(row);
      if (suppressed) return { skip: suppressed };
      const hold = timed ? notBefore(timed, row, new Date()) : null;
      if (hold) return { hold };
      if (row.month !== roomFor) {
        try {
          await worker(accountId, (tx) => requireRoomInNewMonth(tx, accountId, broadcastId, input.retrying));
        } catch (error) {
          if (error instanceof PlanLimitError) return 'plan_limit';
          throw error;
        }
        roomFor = row.month;
      }
      return 'go';
    },
    take: async (whatsappConfigId = input.whatsappConfigId) => {
      if (timeZone === null || !counted.has(whatsappConfigId)) return true;
      const day = localDay(new Date(), timeZone);
      if (day !== countedFrom.get(whatsappConfigId)) {
        await worker(accountId, (tx) => startDay(tx, accountId, whatsappConfigId, day, timeZone));
        countedFrom.set(whatsappConfigId, day);
      }
      return worker(accountId, (tx) => takePlace(tx, accountId, whatsappConfigId, day));
    },
  };
}

interface GateRow {
  status: string; send_window_start: number | null; send_window_end: number | null; send_window_time_zone: string | null;
  same_number: boolean; has_contact: boolean; opted_out_at: string | null; blocked_at: string | null; connected: boolean; month: string;
  pending: boolean; send_after: Date | null; zone_key: string;
}

/** Everything about one person's send that can change while a pass runs, in one read. */
export async function readGate(tx: TenantTransaction, accountId: string, recipientRowId: string, whatsappConfigId: string,
  /** The pass was planned with several numbers (backlog 74). */
  several = false): Promise<GateRow | null> {
  const [row] = await tx.$queryRaw<GateRow[]>`
    SELECT b.status, b.send_window_start, b.send_window_end, b.send_window_time_zone,
      (CASE WHEN ${several} THEN ${personNumberSql} = ${whatsappConfigId}::uuid ELSE b.number_mode IS NULL END) AS same_number,
      c.id IS NOT NULL AS has_contact, c.opted_out_at::text AS opted_out_at, c.blocked_at::text AS blocked_at,
      EXISTS(SELECT 1 FROM whatsapp_config w WHERE w.account_id=${accountId}::uuid AND w.id=${whatsappConfigId}::uuid
        AND NOT (w.status='disconnected' AND COALESCE(w.access_token,'')='')) AS connected,
      date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE})::date::text AS month,
      r.status='pending' AS pending, r.send_after, ${zoneKeySql} AS zone_key
    FROM broadcast_recipients r
    JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
    WHERE r.account_id=${accountId}::uuid AND r.id=${recipientRowId}::uuid`;
  return row ?? null;
}

async function numberLimit(tx: TenantTransaction, accountId: string, whatsappConfigId: string): Promise<number | null> {
  const [row] = await tx.$queryRaw<{ per_day: number | null }[]>`SELECT per_day FROM campaign_number_limits
    WHERE account_id=${accountId}::uuid AND whatsapp_config_id=${whatsappConfigId}::uuid`;
  return row?.per_day ?? null;
}

/** The day's row, starting at what campaigns already sent from this number today (the limit or the switch came later in the day). */
export async function startDay(tx: TenantTransaction, accountId: string, whatsappConfigId: string, day: string, timeZone: string): Promise<void> {
  const [found] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM campaign_number_days
    WHERE account_id=${accountId}::uuid AND whatsapp_config_id=${whatsappConfigId}::uuid AND day=${day}::date`;
  if (found) return;
  await tx.$executeRaw`
    INSERT INTO campaign_number_days(account_id,whatsapp_config_id,day,taken)
    SELECT ${accountId}::uuid, ${whatsappConfigId}::uuid, ${day}::date, count(*)::int
    FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    WHERE r.account_id=${accountId}::uuid AND r.sent_at >= (${day}::date)::timestamp AT TIME ZONE ${timeZone}
      AND ${personNumberSql}=${whatsappConfigId}::uuid
    ON CONFLICT (account_id,whatsapp_config_id,day) DO NOTHING`;
}

/** Adds one only while the count is below the limit as it is now; PostgreSQL locks the row, so the last place goes to one sender. */
export async function takePlace(tx: TenantTransaction, accountId: string, whatsappConfigId: string, day: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`
    INSERT INTO campaign_number_days AS d (account_id,whatsapp_config_id,day,taken)
    VALUES(${accountId}::uuid,${whatsappConfigId}::uuid,${day}::date,1)
    ON CONFLICT (account_id,whatsapp_config_id,day) DO UPDATE SET taken=d.taken+1
      WHERE d.taken < COALESCE((SELECT l.per_day FROM campaign_number_limits l
        WHERE l.account_id=${accountId}::uuid AND l.whatsapp_config_id=${whatsappConfigId}::uuid), 2147483647)
    RETURNING 1`;
  return rows.length > 0;
}

/**
 * A campaign made in an earlier month (Asia/Kolkata, like the plan's meter) needs room for its waiting people in the current
 * one before it sends: creation counted them in the old month. Asked once per campaign and month; from then on its waiting
 * people count for everyone else too (outboundMessagesCommitted reads plan_month). Throws PlanLimitError without room.
 * With nobody to count it is not noted, or a later "Retry failed" would no longer be asked.
 * LOCK ORDER: the campaign's row, then the plan's lock, as an API batch does (api-campaign.ts).
 */
export async function requireRoomInNewMonth(tx: TenantTransaction, accountId: string, broadcastId: string, retrying = 0): Promise<void> {
  const [due] = await tx.$queryRaw<{ month: string; waiting: number }[]>`
    WITH month AS (SELECT date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AS local)
    SELECT m.local::date::text AS month, (SELECT count(*)::int FROM broadcast_recipients r
        WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status IN ('pending','held')
          AND r.created_at < m.local AT TIME ZONE ${BILLING_TIME_ZONE}) AS waiting
    FROM broadcasts b, month m WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid
      AND b.created_at < m.local AT TIME ZONE ${BILLING_TIME_ZONE} AND (b.plan_month IS NULL OR b.plan_month < m.local::date)
    FOR UPDATE OF b`;
  const people = due ? due.waiting || retrying : 0;
  if (!people) return;
  await requireCampaignSendRoom(tx, accountId, people);
  await tx.$executeRaw`UPDATE broadcasts SET plan_month=${due.month}::date WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
}

/** When a campaign that reached the limit now goes on: the next day, at the start of its window or 09:00. */
export async function dayWaitUntil(accountId: string, broadcastId: string, now = new Date()): Promise<Date> {
  return worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<Parameters<typeof windowFromRow>[0][]>`SELECT send_window_start, send_window_end, send_window_time_zone
      FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
    return nextDayStart(now, await workspaceTimezone(tx, accountId), row ? windowFromRow(row) : null);
  });
}

/** Marks a sending campaign as waiting and tells the admins once per campaign and day. Its job is already queued. */
export async function markWaiting(accountId: string, broadcastId: string, until: Date): Promise<void> {
  await worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ name: string | null }[]>`
      UPDATE broadcasts SET waiting_until=${until}, waiting_reason='daily_limit', updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND status='sending' RETURNING name`;
    if (!row) return;
    const timeZone = await workspaceTimezone(tx, accountId);
    const at = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(until);
    await createNotification(tx, {
      accountId,
      userIds: await workspaceAdmins(tx, accountId),
      event: 'usage_limit',
      title: 'Campaign waits: daily limit reached',
      body: `"${row.name?.trim().slice(0, 120) || 'Your campaign'}" goes on by itself on ${at}: its number reached your own daily limit of campaign messages. ` +
        'To go on sooner, raise the limit on the Campaigns page, then press "Go on now" on the campaign page.',
      link: `/broadcasts/${broadcastId}`,
      dedupeKey: `campaign-daily-limit:${broadcastId}:${localDay(until, timeZone)}`,
    });
  });
}

/**
 * "Go on now" on a campaign that waits: its own waiting job runs now, with everything it carries. 'full': its number still has
 * no place today, and nothing changes. False: it does not wait, or no job is left for its waiting people (it ran while the
 * number was disconnected or the workspace on hold), and the caller queues a pass, which waits by itself if there is no room.
 */
export async function goOnNow(scope: TenantContext, broadcastId: string): Promise<boolean | 'full'> {
  return withTenant(scope, async (tx) => {
    const [row] = await tx.$queryRaw<{ waiting_until: Date | null; number: string | null }[]>`
      SELECT b.waiting_until, COALESCE(b.whatsapp_config_id, (SELECT w.id FROM whatsapp_config w WHERE w.account_id=b.account_id AND w.is_default))::text AS number
      FROM broadcasts b WHERE b.account_id=${scope.accountId}::uuid AND b.id=${broadcastId}::uuid AND b.status='sending'
      FOR UPDATE OF b`;
    if (!row) return false;
    // A job that only retries failed people does not help while others still wait to be sent to.
    const [{ queued, due }] = await tx.$queryRaw<{ queued: boolean; due: boolean }[]>`
      SELECT count(*) > 0 AS queued, COALESCE(bool_or(j.run_at <= now() + interval '5 seconds'), false) AS due
      FROM jobs j WHERE j.tenant_id=${scope.accountId}::uuid AND j.type='broadcast.dispatch' AND j.status='pending' AND j.payload->>'broadcastId'=${broadcastId}
        AND (j.payload->>'scope' IS DISTINCT FROM 'failed' OR NOT EXISTS (SELECT 1 FROM broadcast_recipients r
          WHERE r.account_id=${scope.accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='pending'))`;
    // Somebody else pressed a moment ago: their job is on its way.
    if (!row.waiting_until) return due;
    if (queued) {
      // With several numbers the ones that have room go on, and the others wait by themselves.
      const numbers = (await numbersInUse(tx, scope.accountId, broadcastId, ['pending']))?.map((n) => n.id) ?? (row.number ? [row.number] : []);
      if (numbers.length && (await fullNumbers(tx, scope.accountId, numbers)).length === numbers.length) return 'full';
    }
    await tx.$executeRaw`UPDATE broadcasts SET waiting_until=NULL, waiting_reason=NULL, updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid`;
    await tx.$executeRaw`UPDATE jobs SET run_at=${new Date()}, updated_at=now()
      WHERE tenant_id=${scope.accountId}::uuid AND type='broadcast.dispatch' AND status='pending'
        AND payload->>'broadcastId'=${broadcastId} AND run_at >= ${row.waiting_until}`;
    return queued;
  }, getWorkerPrisma());
}

/** Which of these numbers have no place left today. */
async function fullNumbers(tx: TenantTransaction, accountId: string, ids: readonly string[]): Promise<string[]> {
  const day = localDay(new Date(), await workspaceTimezone(tx, accountId));
  const full: string[] = [];
  for (const id of ids) {
    const limit = await numberLimit(tx, accountId, id);
    if (limit !== null && await usedOn(tx, accountId, id, day) >= limit) full.push(id);
  }
  return full;
}

/**
 * The numbers a pass needs, and which of them have no place left today; null with one number (backlog 74). A "Retry failed" pass
 * plans the people of a full number too: it holds them itself, by name, for the next day. `out`: numbers that cannot send, whose
 * failed people it leaves as they are, and with `allowed` (see numbersToRetry) every other one.
 */
export async function numbersOfPass(accountId: string, broadcastId: string, scope: ResumeScope, allowed?: readonly string[]): Promise<{ all: string[]; full: string[]; out?: string[] } | null> {
  return worker(accountId, async (tx) => {
    if (scope === 'failed') {
      const retry = await numbersToRetry(tx, accountId, broadcastId, allowed);
      return retry && { all: retry.all, full: [], out: retry.out };
    }
    const all = (await numbersInUse(tx, accountId, broadcastId, scope === 'all' ? ['pending', 'failed'] : [scope]))?.map((n) => n.id);
    return all ? { all, full: scope === 'pending' ? await fullNumbers(tx, accountId, all) : [] } : null;
  });
}

/** Some failed people of a campaign with several numbers can be tried again today: one of their numbers still has a place. */
export async function retryHasRoom(accountId: string, broadcastId: string, allowed?: readonly string[]): Promise<boolean> {
  return worker(accountId, async (tx) => {
    const numbers = (await numbersToRetry(tx, accountId, broadcastId, allowed))?.all ?? [];
    return (await fullNumbers(tx, accountId, numbers)).length < numbers.length;
  });
}

/** Somebody waits on a number of this campaign that still has a place today, so the campaign as a whole does not wait. */
export async function othersHaveRoom(accountId: string, broadcastId: string): Promise<boolean> {
  const waiting = await numbersOfPass(accountId, broadcastId, 'pending');
  return !!waiting && waiting.full.length < waiting.all.length;
}

async function usedOn(tx: TenantTransaction, accountId: string, whatsappConfigId: string, day: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ taken: number }[]>`SELECT taken FROM campaign_number_days
    WHERE account_id=${accountId}::uuid AND whatsapp_config_id=${whatsappConfigId}::uuid AND day=${day}::date`;
  return row?.taken ?? 0;
}

/** A number's own limit and what is used of it on the day of `at`; null without a limit. */
export async function ownDailyLimit(tx: TenantTransaction, accountId: string, whatsappConfigId: string, at: Date): Promise<{ perDay: number; usedToday: number } | null> {
  const perDay = await numberLimit(tx, accountId, whatsappConfigId);
  if (perDay === null) return null;
  return { perDay, usedToday: await usedOn(tx, accountId, whatsappConfigId, localDay(at, await workspaceTimezone(tx, accountId))) };
}

/** The workspace's numbers with their limits; null when the switch is off and none has one. Only the numbers this member may use. */
export async function readDailyLimits(tx: TenantTransaction, scope: TenantContext): Promise<NumberDailyLimit[] | null> {
  const { accountId } = scope;
  const access = await campaignNumberAccess(tx, scope);
  const day = localDay(new Date(), await workspaceTimezone(tx, accountId));
  const rows = await tx.$queryRaw<(Omit<NumberDailyLimit, 'meta_per_day'> & { tier: string | null })[]>`
    SELECT w.id::text AS id, w.display_name AS name, w.display_phone_number AS phone, l.per_day, COALESCE(d.taken,0) AS used_today, w.messaging_limit_tier AS tier
    FROM whatsapp_config w
    LEFT JOIN campaign_number_limits l ON l.account_id=w.account_id AND l.whatsapp_config_id=w.id
    LEFT JOIN campaign_number_days d ON d.account_id=w.account_id AND d.whatsapp_config_id=w.id AND d.day=${day}::date
    WHERE w.account_id=${accountId}::uuid AND (w.status='connected' OR l.per_day IS NOT NULL)
    ORDER BY w.is_default DESC NULLS LAST, w.created_at`;
  const shown = rows.filter((row) => (campaignDailyLimitEnabled() || row.per_day !== null) && allowsNumber(access, row.id));
  if (!shown.length && !campaignDailyLimitEnabled()) return null;
  return shown.map(({ tier, ...row }) => {
    const meta = parseMessagingLimit(tier);
    return { ...row, meta_per_day: meta?.kind === 'tier' ? meta.perDay : null };
  });
}

/** Sets or clears one number's limit, as the member (row-level security allows admins and owners only). */
export async function saveDailyLimit(tx: TenantTransaction, scope: TenantContext, whatsappConfigId: string, perDay: number | null): Promise<void> {
  const [number] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM whatsapp_config WHERE account_id=${scope.accountId}::uuid AND id=${whatsappConfigId}::uuid`;
  if (!number) throw new AuthError('Number unavailable', 404, 'not_found');
  await assertCampaignNumbers(tx, scope, [whatsappConfigId]);
  await tx.$executeRaw`
    INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day,updated_by)
    VALUES(${scope.accountId}::uuid,${whatsappConfigId}::uuid,${perDay}::int,${scope.userId ?? null}::uuid)
    ON CONFLICT (account_id,whatsapp_config_id) DO UPDATE SET per_day=EXCLUDED.per_day, updated_by=EXCLUDED.updated_by, updated_at=now()`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${scope.accountId}::uuid,${scope.userId ?? null}::uuid,'campaigns.daily_limit_changed',${whatsappConfigId},${JSON.stringify({ per_day: perDay })}::jsonb)`;
}
