// P3 row 10 (Rules into Flows): the `schedule` flow trigger, the flow form of the time_based rule.
// Each minute's automation.schedule job (per workspace, with its catch-up range) also calls
// queueFlowScheduleSlots: for every live schedule flow, each cron occurrence in the range resolves
// the flow's audience (the rules' scheduled audiences, caps and plan checks) and queues one
// flow.schedule_start job per contact (dedupe per flow, occurrence and contact), so a retried
// minute queues nothing twice. The start job starts an event run whose start key is the occurrence,
// so a retried start finds the run it started. Behind AUTOMATION_RULES_INTO_FLOWS_ENABLED; on
// Instagram also behind INSTAGRAM_SCHEDULED_AUTOMATIONS_ENABLED, like the rules. Ids only in payloads
// and logs.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { defaultMaxAttempts } from '@/lib/jobs/retry';
import { scheduledSlotsBetween } from '@/lib/jobs/schedule';
import { ScheduledAudienceError, scheduledAudienceRecipients } from '@/lib/jobs/scheduled-audience';
import { validCronSchedule } from '@/lib/automations/scheduled-contract';
import { isValidTimeZone } from '@/lib/automations/time-of-day';
import { assertFeature, assertWithinLimit, getEntitlements, PlanLimitError } from '@/lib/billing/entitlements';
import { requireCampaignSendRoom } from '@/lib/billing/limits';
import { instagramScheduledAutomationsEnabled } from '@/lib/instagram/config';
import { instagramAutomationAllowed } from '@/lib/contacts/channel-consent';
import { databaseAdmin } from './admin-client';
import type { EventRunStart } from './engine/start';
import { rulesIntoFlowsEnabled } from './contact-event-start';

export const FLOW_SCHEDULE_START_JOB = 'flow.schedule_start';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;

/** The start key of a scheduled run: one per contact and occurrence (per flow, by the unique index). */
export function scheduleStartKey(contactId: string, slot: string): string {
  return `schedule:${contactId.toLowerCase()}:${slot}`;
}

/** The time zone a schedule flow runs in: its own when valid, else AUTOMATION_TIMEZONE, else UTC (as the rules). */
export function scheduleTimeZone(config: Record<string, unknown> | null | undefined): string {
  const zone = config?.timezone;
  if (typeof zone === 'string' && zone && isValidTimeZone(zone)) return zone;
  const fallback = process.env.AUTOMATION_TIMEZONE;
  return fallback && isValidTimeZone(fallback) ? fallback : 'UTC';
}

type ScheduleFlow = { id: string; trigger_config: Record<string, unknown> | null; channel_scope: string | null; published_at: Date };

/**
 * Queues the schedule flows' starts for the minutes from..to (the automation.schedule job's range).
 * A caught-up minute from before the flow's version was published never fires it; the job's own
 * minute is evaluated as before. An audience that is invalid, too large or not allowed by the plan
 * skips that occurrence (logged with the flow id); any other failure throws, so the minute retries
 * and the dedupe keys keep it from queueing twice. Returns how many starts were queued.
 */
export async function queueFlowScheduleSlots(accountId: string, from: Date, to: Date, assertLease: () => void = () => {}): Promise<number> {
  if (!rulesIntoFlowsEnabled()) return 0;
  const flows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<ScheduleFlow[]>`
    SELECT f.id::text AS id, v.trigger_config, v.channel_scope, v.published_at FROM flows f
    JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
    WHERE f.account_id=${accountId}::uuid AND f.status='active' AND v.trigger_type='schedule'`, getWorkerPrisma());
  const current = to.toISOString();
  let queued = 0;
  for (const flow of flows) {
    const config = flow.trigger_config ?? {};
    if (!validCronSchedule(config.schedule)) continue;
    const instagram = flow.channel_scope === 'instagram';
    if (instagram && !instagramScheduledAutomationsEnabled()) continue;
    const publishedMinute = Math.floor(new Date(flow.published_at).getTime() / 60_000) * 60_000;
    const slots = scheduledSlotsBetween(config.schedule as string, scheduleTimeZone(config), from, to)
      .filter((slot) => slot === current || Date.parse(slot) >= publishedMinute);
    for (const slot of slots) queued += await queueOccurrence(accountId, flow, slot, instagram, assertLease);
  }
  return queued;
}

async function queueOccurrence(accountId: string, flow: ScheduleFlow, slot: string, instagram: boolean,
  assertLease: () => void): Promise<number> {
  const config = flow.trigger_config ?? {};
  // The flow's channel: a conversation there (Instagram: subscribed), and once_per_contact: no run of this flow yet.
  const channel = instagram
    ? Prisma.sql`c.instagram_opted_out_at IS NULL AND EXISTS (SELECT 1 FROM conversations v WHERE v.account_id=${accountId}::uuid
        AND v.contact_id=c.id AND v.channel='instagram')`
    : Prisma.sql`EXISTS (SELECT 1 FROM conversations v WHERE v.account_id=${accountId}::uuid AND v.contact_id=c.id
        AND COALESCE(v.channel, 'whatsapp')='whatsapp')`;
  const once = config.once_per_contact === true
    ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM flow_runs r WHERE r.account_id=${accountId}::uuid AND r.flow_id=${flow.id}::uuid
        AND r.contact_id=c.id)`
    : Prisma.empty;
  let contactIds: string[];
  try {
    contactIds = await scheduledAudienceRecipients(databaseAdmin({ accountId, role: 'owner' }), accountId, config.audience,
      Prisma.sql`${channel} ${once}`);
    if (!contactIds.length) return 0;
    // A schedule that messages people is a recurring campaign: the same plan checks as a time_based rule, per occurrence.
    await withTenant({ accountId }, async (tx) => {
      const plan = await getEntitlements(tx, accountId);
      assertFeature(plan, 'broadcasts');
      assertFeature(plan, 'campaign_scheduling');
      assertWithinLimit(plan, 'campaign_recipients', contactIds.length);
      await requireCampaignSendRoom(tx, accountId, contactIds.length, plan);
    }, getWorkerPrisma());
  } catch (error) {
    if (error instanceof ScheduledAudienceError || error instanceof PlanLimitError) {
      console.warn('[flows] scheduled flow occurrence skipped', { flowId: flow.id, reason: error instanceof PlanLimitError ? 'plan' : 'audience' });
      return 0;
    }
    throw error;
  }
  assertLease();
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw(Prisma.sql`
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    SELECT ${FLOW_SCHEDULE_START_JOB}, ${accountId}::uuid,
      jsonb_build_object('flowId', ${flow.id}::text, 'contactId', id::text, 'slot', ${slot}::text),
      'flow-schedule-start:' || ${flow.id}::text || ':' || ${slot}::text || ':' || id::text, ${defaultMaxAttempts(FLOW_SCHEDULE_START_JOB)}
    FROM unnest(${contactIds}::uuid[]) AS id
    ON CONFLICT (dedupe_key) DO NOTHING`), getWorkerPrisma());
  return contactIds.length;
}

/**
 * The `flow.schedule_start` job: one scheduled flow's event run for one contact, on the contact's
 * most recently active conversation on the flow's channel (a WhatsApp flow tied to a number: that
 * number). Flag off, a flow no longer live, a blocked or opted-out contact, or no conversation: nothing.
 */
export async function handleFlowScheduleStart(accountId: string, payload: Record<string, unknown>): Promise<EventRunStart> {
  if (!rulesIntoFlowsEnabled()) return 'unavailable';
  const flowId = typeof payload.flowId === 'string' && UUID.test(payload.flowId) ? payload.flowId.toLowerCase() : null;
  const contactId = typeof payload.contactId === 'string' && UUID.test(payload.contactId) ? payload.contactId.toLowerCase() : null;
  const slot = typeof payload.slot === 'string' && SLOT.test(payload.slot) ? payload.slot : null;
  if (!flowId || !contactId || !slot) throw new Error('Invalid flow schedule start');
  const db = databaseAdmin();
  const [flow, contact] = await Promise.all([
    db.from('flows').select('id, status, channel_scope, whatsapp_config_id').eq('account_id', accountId).eq('id', flowId).maybeSingle(),
    db.from('contacts').select('id, blocked_at, opted_out_at').eq('account_id', accountId).eq('id', contactId).maybeSingle(),
  ]);
  if (flow.error || contact.error) throw new Error('Scheduled flow lookup failed');
  const row = flow.data as { status?: string; channel_scope?: string | null; whatsapp_config_id?: string | null } | null;
  const person = contact.data as { blocked_at?: string | null; opted_out_at?: string | null } | null;
  if (!row || row.status !== 'active' || !person || person.blocked_at || person.opted_out_at) return 'unavailable';
  const instagram = row.channel_scope === 'instagram';
  if (instagram && (!instagramScheduledAutomationsEnabled() || !(await instagramAutomationAllowed(accountId, contactId)))) return 'unavailable';
  let query = db.from('conversations').select('id').eq('account_id', accountId).eq('contact_id', contactId);
  query = instagram ? query.eq('channel', 'instagram') : query.neq('channel', 'instagram').neq('channel', 'messenger');
  if (!instagram && row.whatsapp_config_id) query = query.eq('whatsapp_config_id', row.whatsapp_config_id);
  const conversation = await query.order('last_message_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle();
  if (conversation.error) throw new Error('Scheduled flow conversation lookup failed');
  const target = (Array.isArray(conversation.data) ? conversation.data[0] : conversation.data) as { id: string } | null | undefined;
  if (!target) return 'unavailable';
  // Loaded on use: the engine imports the tag writer, which imports the flag module.
  const { startEventRun } = await import('./engine');
  return startEventRun({ accountId, flowId, contactId, conversationId: target.id, startKey: scheduleStartKey(contactId, slot) });
}
