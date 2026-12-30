// P3 row 10a (Rules into Flows): flows start on the rule-only contact events.
//
// Triggers: tag_removed, field_changed, conversation_assigned and contact_date (a date in a contact's
// date custom field, in the workspace time zone, optionally every year). Behind
// AUTOMATION_RULES_INTO_FLOWS_ENABLED (default off): while off nothing is queued here, a job already
// queued starts nothing, and the flows API refuses to create or switch to these triggers (stored
// flows stay stored and never fire).
//
// Each start is an *event run* (flow_runs.run_kind 'event'): it runs alongside a chat run on the
// conversation, never answers an inbound message, and may only send and end (the publish validator
// refuses waiting steps). Its start key is unique per flow (flow_runs_event_start_key_idx):
//   - contact events: `event:<kind>:<contact>:<30 s bucket of the event time>:<flow>`, so a flow
//     starts at most once per 30 s per contact, and a retried job finds the run it started;
//   - dates: `date:<contact>:<YYYY-MM-DD>`, recorded in flow_date_trigger_fires in the same
//     transaction as the job, so a later sweep the same day never queues it again. The date is the
//     contact's own (the coming birthday), not the day of sending: with `days_before` (backlog 73,
//     FLOW_DATE_DAYS_BEFORE_ENABLED) a changed number of days never starts a flow twice for one date.
//
// Durability: every event is queued as a job in the same transaction as the write that caused it
// (the tag removal, the field write, the assignment: queue before acknowledge). The same events the
// rules get, from the same writers: bulk tag, field and import actions write directly and raise
// none, so they start no event flow. Loop guard: an event run carries its event id
// (`_contact_event_id`, contact-event-origin.ts) and its own writes pass it on; the job's dedupe key
// is per contact, event id and subject, so a flow cannot start again from its own write, and the
// 30-second throttle bounds anything else.
//
// No customer content is queued or logged: ids, a field key and a date only.
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { defaultMaxAttempts } from '@/lib/jobs/retry';
import { isValidTimeZone } from '@/lib/automations/time-of-day';
import { instagramAutomationAllowed } from '@/lib/contacts/channel-consent';
import type { Channel } from '@/lib/channels/capabilities';
import { databaseAdmin } from './admin-client';
import type { EventRunStart } from './engine/start';
import { effectiveFlow, loadPublishedVersions } from './versions';
import { addCalendarDays, daysBeforeOf, flowDateDaysBeforeEnabled } from './date-days-before';
import { RULES_INTO_FLOWS_TRIGGERS, type FlowRow } from './types';
import { isPaymentEventTrigger, paymentEventTriggersEnabled } from '@/lib/events/payment-events-flag';
import { runsNoAutomation } from '@/lib/webchat/channel-guard';

/** The Rules-into-Flows switch (docs/release/feature-flags.md). Default off. */
export function rulesIntoFlowsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AUTOMATION_RULES_INTO_FLOWS_ENABLED?.trim() === 'true';
}

/**
 * Whether the flows API must refuse this trigger: a Rules-into-Flows trigger, or one of backlog 348's payment triggers, while its flag is off
 * (create, template override and a switch to it are refused; a stored flow stays stored and never fires).
 */
export function flowTriggerGatedOff(triggerType: unknown, env: Record<string, string | undefined> = process.env): boolean {
  if (isPaymentEventTrigger(triggerType)) return !paymentEventTriggersEnabled(env);
  return typeof triggerType === 'string' && (RULES_INTO_FLOWS_TRIGGERS as readonly string[]).includes(triggerType) && !rulesIntoFlowsEnabled(env);
}

export const FLOW_CONTACT_EVENT_JOB = 'flow.contact_event';
export const FLOW_DATE_SWEEP_JOB = 'flow.date_sweep';
export const FLOW_DATE_START_JOB = 'flow.date_start';
/** A date start's dedupe key: this, then `<flow>:<contact>:<date>`. */
const DATE_JOB_KEY = 'flow-date-start:';

/** One start per contact and flow per this many milliseconds (the start key's bucket). */
export const EVENT_THROTTLE_MS = 30_000;
/** Most contacts one date sweep records per flow; the rest are picked up by the next hourly sweep. */
export const DATE_SWEEP_BATCH = 2000;
/** The local hour a contact_date flow starts from when its trigger sets none. */
export const DEFAULT_DATE_HOUR = 9;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELD_KEY = /^(name|email|company|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A contact event the tag and field writers raise (as the rules' ContactEvent, without values). */
export type FlowContactEvent = { type: 'tag_removed'; tagId: string } | { type: 'field_changed'; field: string };

const KINDS = ['tag_removed', 'field_changed', 'conversation_assigned', 'message_received'] as const;
type Kind = (typeof KINDS)[number];

/** The start key of a contact-event run: one per contact, flow and 30-second bucket of the event. */
export function eventStartKey(kind: Kind, contactId: string, at: number, flowId: string): string {
  return `event:${kind}:${contactId.toLowerCase()}:${Math.floor(at / EVENT_THROTTLE_MS)}:${flowId.toLowerCase()}`;
}

/** The start key of a date run: one per contact and local date (per flow, by the unique index). */
export function dateStartKey(contactId: string, occurrence: string): string {
  return `date:${contactId.toLowerCase()}:${occurrence}`;
}

/**
 * Queues `event` for the workspace's live flows that start on it, inside the writer's transaction
 * (called from queueContactEvent, contacts/tag-write.ts). Nothing while the flag is off, and nothing
 * for a workspace whose live flows' published versions do not start on this kind of event. One job
 * per contact, event id and subject: the same event id raised again (a flow's own write, the loop
 * guard) queues nothing.
 */
export async function queueFlowContactEvent(tx: TenantTransaction, input: {
  accountId: string; contactId: string; eventId: string; event: FlowContactEvent; at?: number;
}): Promise<void> {
  if (!rulesIntoFlowsEnabled()) return;
  const { event } = input;
  const subject = event.type === 'tag_removed' ? event.tagId : event.field;
  const payload = {
    kind: event.type, contactId: input.contactId, eventId: input.eventId, at: input.at ?? Date.now(),
    ...(event.type === 'tag_removed' ? { tagId: event.tagId } : { field: event.field }),
  };
  await tx.$executeRaw(Prisma.sql`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    SELECT ${FLOW_CONTACT_EVENT_JOB}, ${input.accountId}::uuid, ${JSON.stringify(payload)}::jsonb,
      ${`flow-contact-event:${input.contactId}:${input.eventId}:${event.type}:${subject}`}, ${defaultMaxAttempts(FLOW_CONTACT_EVENT_JOB)}
    WHERE EXISTS (SELECT 1 FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
      WHERE f.account_id=${input.accountId}::uuid AND f.status='active' AND v.trigger_type=${event.type})
    ON CONFLICT (dedupe_key) DO NOTHING`);
}

/**
 * Queues a message_received event for an inbound message (called from dispatchInboundToFlows, inside
 * the inbound job, before the message goes to any chat run). One job per conversation and message id,
 * so a retried inbound job queues nothing new; the job's time is fixed when it is queued, so its start
 * key (and the 30-second throttle) is the same on every retry. Nothing while the flag is off or while
 * no live published version starts on message_received. Ids only.
 */
export async function queueFlowMessageEvent(input: {
  accountId: string; contactId: string; conversationId: string; messageId: string;
}): Promise<void> {
  if (!rulesIntoFlowsEnabled() || !input.messageId) return;
  const payload = { kind: 'message_received', contactId: input.contactId, conversationId: input.conversationId,
    eventId: randomUUID(), at: Date.now() };
  await withTenant({ accountId: input.accountId, role: 'owner' }, (tx) => tx.$executeRaw(Prisma.sql`
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    SELECT ${FLOW_CONTACT_EVENT_JOB}, ${input.accountId}::uuid, ${JSON.stringify(payload)}::jsonb,
      ${`flow-message-event:${input.conversationId}:${input.messageId.slice(0, 200)}`}, ${defaultMaxAttempts(FLOW_CONTACT_EVENT_JOB)}
    WHERE EXISTS (SELECT 1 FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
      WHERE f.account_id=${input.accountId}::uuid AND f.status='active' AND v.trigger_type='message_received')
    ON CONFLICT (dedupe_key) DO NOTHING`), getWorkerPrisma());
}

const uuid = (value: unknown): string => {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid flow event identifier');
  return value.toLowerCase();
};

/** Whether a live flow's trigger config matches the event's subject. */
export function contactEventMatches(kind: Kind, config: Record<string, unknown> | null | undefined,
  subject: { tagId?: string; field?: string; agentId?: string }): boolean {
  const cfg = config ?? {};
  if (kind === 'tag_removed') return typeof cfg.tag_id === 'string' && cfg.tag_id.toLowerCase() === subject.tagId;
  if (kind === 'field_changed') return typeof cfg.field === 'string' && cfg.field === subject.field;
  // message_received: every message.
  if (kind === 'message_received') return true;
  // conversation_assigned: any member, or only assignments to the chosen one.
  return cfg.agent_id === undefined || cfg.agent_id === null || cfg.agent_id === ''
    || (typeof cfg.agent_id === 'string' && cfg.agent_id.toLowerCase() === subject.agentId);
}

/** The workspace's live flows, overlaid with their published versions (what a run starts on). */
async function liveFlows(accountId: string) {
  const db = databaseAdmin();
  const active = await db.from('flows').select('*').eq('account_id', accountId).eq('status', 'active')
    .order('created_at', { ascending: true });
  if (active.error) throw new Error('Event flow lookup failed');
  const live = ((active.data ?? []) as FlowRow[]).filter((f) => f.account_id === accountId && f.status === 'active' && f.published_version_id);
  if (!live.length) return [];
  const versions = await loadPublishedVersions(accountId, live.map((f) => f.published_version_id as string));
  return live.flatMap((f) => {
    const version = versions.get(f.published_version_id as string);
    return version && version.flow_id === f.id ? [effectiveFlow(f, version)] : [];
  });
}

/**
 * The `flow.contact_event` job: starts an event run of every live flow whose trigger matches, on the
 * event's conversation (an assignment) or the contact's most recently active one. Business-initiated:
 * a blocked contact, one who sent STOP, or (Instagram) one unsubscribed gets no run. Returns how many
 * runs started. Flag off: nothing.
 */
export async function handleFlowContactEvent(accountId: string, payload: Record<string, unknown>): Promise<number> {
  if (!rulesIntoFlowsEnabled()) return 0;
  const kind = payload.kind as Kind;
  if (!(KINDS as readonly string[]).includes(kind)) throw new Error('Invalid flow event kind');
  const contactId = uuid(payload.contactId);
  const eventId = uuid(payload.eventId);
  const at = Number(payload.at);
  if (!Number.isSafeInteger(at) || at <= 0) throw new Error('Invalid flow event time');
  const subject = {
    ...(kind === 'tag_removed' ? { tagId: uuid(payload.tagId) } : {}),
    ...(kind === 'conversation_assigned' ? { agentId: uuid(payload.agentId) } : {}),
    ...(kind === 'field_changed' ? { field: typeof payload.field === 'string' && FIELD_KEY.test(payload.field) ? payload.field : '' } : {}),
  };
  if (kind === 'field_changed' && !subject.field) throw new Error('Invalid flow event field');
  const conversationId = payload.conversationId === undefined ? undefined : uuid(payload.conversationId);
  if (kind === 'message_received' && !conversationId) throw new Error('Invalid flow event conversation');

  const db = databaseAdmin();
  const conversationQuery = db.from('conversations').select('id, channel, whatsapp_config_id').eq('account_id', accountId)
    .eq('contact_id', contactId);
  const [conversation, contact] = await Promise.all([
    conversationId
      ? conversationQuery.eq('id', conversationId).maybeSingle()
      : conversationQuery.neq('channel', 'messenger').order('last_message_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle(),
    db.from('contacts').select('id, blocked_at, opted_out_at').eq('account_id', accountId).eq('id', contactId).maybeSingle(),
  ]);
  if (conversation.error || contact.error) throw new Error('Event flow ownership lookup failed');
  const row = (Array.isArray(conversation.data) ? conversation.data[0] : conversation.data) as
    { id: string; channel?: string | null; whatsapp_config_id?: string | null } | null | undefined;
  const person = contact.data as { blocked_at?: string | null; opted_out_at?: string | null } | null;
  if (!row || !person || person.blocked_at || person.opted_out_at) return 0;
  // Website chat starts no flows (v1.2-w2).
  if (runsNoAutomation(row.channel)) return 0;
  const channel: Channel = row.channel === 'instagram' ? 'instagram' : 'whatsapp';
  if (channel === 'instagram' && !(await instagramAutomationAllowed(accountId, contactId))) return 0;

  // Loaded on use: the engine imports the tag writer, which imports this module.
  const { flowListensOnConversation, startEventRun } = await import('./engine');
  const target = { channel, whatsappConfigId: row.whatsapp_config_id ?? null };
  const matches = (await liveFlows(accountId)).filter((flow) => flow.trigger_type === kind
    && flowListensOnConversation(flow, target) && contactEventMatches(kind, flow.trigger_config as Record<string, unknown>, subject));
  let started = 0;
  for (const flow of matches) {
    const outcome = await startEventRun({
      accountId, flowId: flow.id, contactId, conversationId: row.id,
      startKey: eventStartKey(kind, contactId, at, flow.id),
      vars: { _contact_event_id: eventId },
    });
    if (outcome === 'started') started += 1;
  }
  return started;
}

// ------------------------------------------------------------ contact_date

/** Whether `year` is a leap year (a 29 February birthday is kept on 28 February otherwise). */
const leapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** The month-days a yearly date trigger matches for `date` (YYYY-MM-DD): today, or today plus its days before. */
export function yearlyMonthDays(date: string): string[] {
  const monthDay = date.slice(5);
  return monthDay === '02-28' && !leapYear(Number(date.slice(0, 4))) ? ['02-28', '02-29'] : [monthDay];
}

/** A contact_date trigger's settings, or null when it is malformed (the validator refuses those). */
export function dateTriggerSettings(config: Record<string, unknown> | null | undefined): { fieldId: string; yearly: boolean; hour: number; daysBefore: number } | null {
  const cfg = config ?? {};
  if (typeof cfg.field_id !== 'string' || !UUID.test(cfg.field_id)) return null;
  const hour = cfg.hour === undefined || cfg.hour === null ? DEFAULT_DATE_HOUR : cfg.hour;
  if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  const daysBefore = daysBeforeOf(cfg);
  if (daysBefore === null) return null;
  return { fieldId: cfg.field_id.toLowerCase(), yearly: cfg.yearly === true, hour, daysBefore };
}

/** Queues one date sweep per workspace per hour (worker scheduler). Nothing while the flag is off. */
export async function scheduleFlowDateSweeps(now = Date.now()): Promise<number> {
  if (!rulesIntoFlowsEnabled()) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_accounts_for_scheduling()`;
  const hour = Math.floor(now / 3_600_000);
  const { enqueueTenantJobs } = await import('@/lib/jobs/queue');
  return enqueueTenantJobs(FLOW_DATE_SWEEP_JOB, {}, accounts.map(({ account_id }) => ({
    tenantId: account_id, dedupeKey: `flow-date-sweep:${account_id}:${hour}`,
  })));
}

/**
 * The `flow.date_sweep` job for one workspace: for each live contact_date flow whose start hour has
 * come in the workspace time zone, records the matching contacts in flow_date_trigger_fires and
 * queues their flow.date_start jobs in the same transaction (queue before acknowledge). The date
 * looked for is today, or today plus the trigger's `days_before` calendar days; a contact already
 * recorded for that date is skipped, so hourly sweeps, retries, a second worker and a changed number
 * of days never queue it twice. A flow with days before does nothing while its switch is off: it
 * never falls back to the day itself. Matching contacts: the date custom field holds that date (or,
 * yearly, its month and day), not blocked, not opted out, with a WhatsApp conversation. Returns how many were queued.
 */
export async function handleFlowDateSweep(accountId: string, now = new Date()): Promise<number> {
  if (!rulesIntoFlowsEnabled()) return 0;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [settings] = await tx.$queryRaw<{ timezone: string | null }[]>`SELECT timezone FROM workspace_inbox_settings
      WHERE account_id=${accountId}::uuid`;
    const zone = settings?.timezone && isValidTimeZone(settings.timezone) ? settings.timezone : 'Asia/Kolkata';
    const [clock] = await tx.$queryRaw<{ today: string; hour: number }[]>`SELECT
      to_char((${now}::timestamptz AT TIME ZONE ${zone})::date, 'YYYY-MM-DD') AS today,
      extract(hour FROM ${now}::timestamptz AT TIME ZONE ${zone})::int AS hour`;
    if (!clock || !DATE.test(clock.today)) return 0;
    const flows = await tx.$queryRaw<{ id: string; trigger_config: Record<string, unknown> | null; channel_scope: string | null }[]>`
      SELECT f.id::text AS id, v.trigger_config, v.channel_scope FROM flows f
      JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
      WHERE f.account_id=${accountId}::uuid AND f.status='active' AND v.trigger_type='contact_date'`;
    let queued = 0;
    for (const flow of flows) {
      const date = dateTriggerSettings(flow.trigger_config);
      if (!date || clock.hour < date.hour || (flow.channel_scope ?? 'whatsapp') === 'instagram') continue;
      if (date.daysBefore && !flowDateDaysBeforeEnabled()) continue;
      const occurrence = addCalendarDays(clock.today, date.daysBefore);
      const match = date.yearly
        ? Prisma.sql`substr(cv.value, 6, 5) = ANY(${yearlyMonthDays(occurrence)}::text[])`
        : Prisma.sql`cv.value = ${occurrence}`;
      const fired = await tx.$queryRaw<{ contact_id: string }[]>(Prisma.sql`
        INSERT INTO flow_date_trigger_fires(account_id, flow_id, contact_id, occurrence_key)
        SELECT ${accountId}::uuid, ${flow.id}::uuid, c.id, ${occurrence}
        FROM contact_custom_values cv
        JOIN custom_fields cf ON cf.account_id=cv.account_id AND cf.id=cv.custom_field_id AND cf.field_type='date'
        JOIN contacts c ON c.account_id=cv.account_id AND c.id=cv.contact_id
        WHERE cv.account_id=${accountId}::uuid AND cv.custom_field_id=${date.fieldId}::uuid AND cv.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          AND ${match} AND c.blocked_at IS NULL AND c.opted_out_at IS NULL
          AND EXISTS (SELECT 1 FROM conversations v WHERE v.account_id=c.account_id AND v.contact_id=c.id
            AND COALESCE(v.channel, 'whatsapp')='whatsapp')
          AND NOT EXISTS (SELECT 1 FROM flow_date_trigger_fires d WHERE d.account_id=cv.account_id AND d.flow_id=${flow.id}::uuid
            AND d.contact_id=c.id AND d.occurrence_key=${occurrence})
        ORDER BY c.id LIMIT ${DATE_SWEEP_BATCH}
        ON CONFLICT DO NOTHING
        RETURNING contact_id::text AS contact_id`);
      if (!fired.length) continue;
      const contactIds = fired.map((row) => row.contact_id);
      await tx.$executeRaw(Prisma.sql`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
        SELECT ${FLOW_DATE_START_JOB}, ${accountId}::uuid,
          jsonb_build_object('flowId', ${flow.id}::text, 'contactId', id::text, 'occurrence', ${occurrence}::text)
            || ${JSON.stringify(date.daysBefore ? { daysBefore: date.daysBefore } : {})}::jsonb,
          ${DATE_JOB_KEY} || ${flow.id}::text || ':' || id::text || ':' || ${occurrence}::text, ${defaultMaxAttempts(FLOW_DATE_START_JOB)}
        FROM unnest(${contactIds}::uuid[]) AS id
        ON CONFLICT (dedupe_key) DO NOTHING`);
      queued += contactIds.length;
    }
    return queued;
  }, getWorkerPrisma());
}

/**
 * The `flow.date_start` job: starts the date flow's event run on the contact's most recently active
 * WhatsApp conversation (on the flow's number when it is tied to one). The start key is the
 * occurrence, so a retried job finds the run it started. Flag off, a blocked or opted-out contact, or
 * no conversation: nothing.
 *
 * The flow runs the version that is live now, so a start queued for another number of days (backlog
 * 73) is refused: its text would go out on the wrong day. So is one before the date while that switch
 * is off. A refused start is given back (releaseDateStart), so the new setting finds the person on its
 * own day. Looked at here first, so a paused chat or a blocked contact cannot hide a changed setting,
 * and again by startEventRun on the very version it starts, so a publish in between changes nothing.
 */
export async function handleFlowDateStart(accountId: string, payload: Record<string, unknown>): Promise<EventRunStart> {
  if (!rulesIntoFlowsEnabled()) return 'unavailable';
  const flowId = uuid(payload.flowId);
  const contactId = uuid(payload.contactId);
  const occurrence = typeof payload.occurrence === 'string' && DATE.test(payload.occurrence) ? payload.occurrence : null;
  if (!occurrence) throw new Error('Invalid flow date occurrence');
  let refused = false;
  const accepts = (config: Record<string, unknown>) => {
    const days = daysBeforeOf(config);
    refused = days !== (payload.daysBefore ?? 0) || (days !== 0 && !flowDateDaysBeforeEnabled());
    return !refused;
  };
  const release = () => releaseDateStart(accountId, { flowId, contactId, occurrence, daysBefore: payload.daysBefore });
  const [live] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ trigger_config: Record<string, unknown> | null }[]>`
    SELECT COALESCE(v.trigger_config, f.trigger_config) AS trigger_config FROM flows f
    LEFT JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id
    WHERE f.account_id=${accountId}::uuid AND f.id=${flowId}::uuid`, getWorkerPrisma());
  if (live && !accepts(live.trigger_config ?? {}) && await release()) return 'unavailable';
  const db = databaseAdmin();
  const [flow, contact] = await Promise.all([
    db.from('flows').select('id, whatsapp_config_id').eq('account_id', accountId).eq('id', flowId).maybeSingle(),
    db.from('contacts').select('id, blocked_at, opted_out_at').eq('account_id', accountId).eq('id', contactId).maybeSingle(),
  ]);
  if (flow.error || contact.error) throw new Error('Date flow lookup failed');
  const person = contact.data as { blocked_at?: string | null; opted_out_at?: string | null } | null;
  if (!flow.data || !person || person.blocked_at || person.opted_out_at) return 'unavailable';
  const tied = (flow.data as { whatsapp_config_id?: string | null }).whatsapp_config_id ?? null;
  let query = db.from('conversations').select('id, channel').eq('account_id', accountId).eq('contact_id', contactId)
    .neq('channel', 'instagram').neq('channel', 'messenger');
  if (tied) query = query.eq('whatsapp_config_id', tied);
  const conversation = await query.order('last_message_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle();
  if (conversation.error) throw new Error('Date flow conversation lookup failed');
  const row = (Array.isArray(conversation.data) ? conversation.data[0] : conversation.data) as { id: string } | null | undefined;
  if (!row) return 'unavailable';
  const { startEventRun } = await import('./engine');
  const outcome = await startEventRun({ accountId, flowId, contactId, conversationId: row.id, startKey: dateStartKey(contactId, occurrence), accepts });
  if (outcome === 'unavailable' && refused) await release();
  return outcome;
}

/**
 * Gives a refused date start back: frees its job key and removes its flow_date_trigger_fires row, in
 * one transaction, so a later sweep can queue the person again. Not when this date already has a run
 * (answers false), and the row stays when the key belongs to a newer job with another number of days.
 * Two workers at once can at most queue one start more; the run's start key still lets only one through.
 */
async function releaseDateStart(accountId: string, start: { flowId: string; contactId: string; occurrence: string; daysBefore: unknown }): Promise<boolean> {
  const { flowId, contactId, occurrence } = start;
  const key = `${DATE_JOB_KEY}${flowId}:${contactId}:${occurrence}`;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [run] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM flow_runs WHERE account_id=${accountId}::uuid
      AND flow_id=${flowId}::uuid AND run_kind='event' AND start_key=${dateStartKey(contactId, occurrence)}`;
    if (run) return false;
    await tx.$executeRaw`UPDATE jobs SET dedupe_key=dedupe_key || ':refused:' || id::text WHERE dedupe_key=${key} AND tenant_id=${accountId}::uuid
      AND COALESCE(payload->'daysBefore', '0'::jsonb)=${JSON.stringify(start.daysBefore ?? 0)}::jsonb`;
    await tx.$executeRaw`DELETE FROM flow_date_trigger_fires WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid
      AND contact_id=${contactId}::uuid AND occurrence_key=${occurrence} AND NOT EXISTS (SELECT 1 FROM jobs WHERE dedupe_key=${key})`;
    return true;
  }, getWorkerPrisma());
}
