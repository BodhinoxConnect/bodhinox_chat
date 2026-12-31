// ============================================================
// SMS campaigns (v2.3-b), on the pattern of ./instagram.
//
//   countSmsAudience()    - who would get it, who is left out and why. Read-only.
//   createSmsBroadcast()  - checks the template, freezes the people and their values, and inserts the campaign, the people and the
//     dispatch job in ONE transaction. The same SQL decides as in the count, so the two cannot differ.
//   deliverSmsBroadcast() - one worker pass, one person at a time: slot, quiet times, weekly limit, then sendSms, which checks consent and
//     hours again in the transaction just before its one call and sends under the person's own intent key.
//   runSmsBroadcastPass() - what the broadcast.dispatch job does with an SMS campaign: the switch, the pass, and what follows it.
//
// The sms_messages row of a person is written just before their send, never ahead: a row that waits (paused, outside the hours, over the
// daily limit) would be ended by the hourly sweep of rows without a job. The person waits as 'pending' instead. A row that ended without
// reaching the provider is opened again on the next try; its intent still decides whether anything may be sent.
//
// Nothing here logs a number, a value or the text.
// ============================================================

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { workspaceTimezone } from '@/lib/analytics/range';
import { appOrigin } from '@/lib/auth/csrf';
import { memberAreaRole } from '@/lib/auth/custom-roles';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { can } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature, requireWithinLimit } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { likePrefix } from '@/lib/flows/replay';
import { createNotification } from '@/lib/inbox/notify';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { enqueueJob, JobHeldError } from '@/lib/jobs/queue';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { queueCampaignWakeUp } from '@/lib/send-guard/campaign';
import { broadcastGuardKey, checkSendGuard, loadActiveSendGuard, MARKETING_LIMIT_SKIP_MESSAGE, releaseSendGuard } from '@/lib/send-guard/guard';
import { SMS_TEMPLATE_KEY, smsCampaignDailyLimit, smsCampaignsEnabled } from '@/lib/sms/config';
import { smsWorkerTx } from '@/lib/sms/connection';
import { smsRefusalSql } from '@/lib/sms/consent';
import { SmsRefusedError } from '@/lib/sms/errors';
import { smsStopLink } from '@/lib/sms/opt-out';
import { paceSms, smsIntervalMs } from '@/lib/sms/pacing';
import { promoSmsHoldUntil, promoSmsNeverOpen } from '@/lib/sms/promo-hours';
import { contactIndianMobile, renderSms, SmsRenderError } from '@/lib/sms/render';
import { sendSms } from '@/lib/sms/send';
import { SMS_CATEGORIES, SMS_PROVIDER_CODES, SMS_TAGS, type SmsCategory, type SmsProvider, type SmsReasonCode, type SmsVariable } from '@/lib/sms/types';
import { broadcastIntentKey, finalizeBroadcastStatus, MAX_THROTTLE_RETRIES, throttleDelayMs } from '@/lib/whatsapp/broadcast-core';
import { FINAL_RECIPIENT_CODES, SMS_PROVIDER_REFUSED_CODE } from '@/lib/whatsapp/send-refusal-codes';
import {
  assertOwnedIds, audienceSchema, audienceSource, CAMPAIGN_LIMITS, csvSendRows, existingCampaign, missingSql, paramsSql, parseSchedule, sendableConditions,
  sendWindowSchema, variableMapping, type CampaignInput,
} from './create-campaign';
import { claimBroadcastStart } from './schedule';
import { recheckRefusal, storedRecheck } from './send-recheck';
import { requeueForSendWindow } from './send-window';
import { SMS_CAMPAIGN_FAULTS, SMS_PAUSE_REASONS, settleSmsRecipient, type SmsPauseReason } from './sms-recipient';

/** People sent to per worker pass at most; the time budget usually ends it earlier. */
export const SMS_PASS_MAX = 1000;
/** So many people in a row without a clear answer, or with the same refusal, stop the campaign: everybody after them would meet the same. */
export const SMS_STOP_AFTER = 5;
/** Refusals about this one person: any number of them in a row says nothing about the next. */
const ABOUT_THE_PERSON: readonly SmsReasonCode[] = ['do_not_disturb', 'opted_out', 'invalid_number', 'phone_unreachable'];
interface Streak { code: SmsReasonCode; n: number }
/** The provider can take an SMS that the operator refuses later, by delivery report. So many newest reports in a row with the same refusal stop the campaign. */
export const SMS_REPORT_STOP_AFTER = 20;

/** A person's own stop link (/u/<code>), for a {#url#} variable. */
const smsVariable = z.union([variableMapping, z.object({ type: z.literal('stop_link') }).strict()]);
type SmsMapping = z.infer<typeof smsVariable>;
const variables = z.record(z.string().min(1).max(40), smsVariable);
/** The template as the member saw it. An SMS never goes out with a text that differs from this one. */
const seenTemplate = z.object({ body: z.string().max(5000), category: z.enum(SMS_CATEGORIES), variables: z.array(z.object({ name: z.string(), tag: z.enum(SMS_TAGS) })).max(100) });
const estimateSchema = z.object({ templateId: z.string().uuid(), template: seenTemplate.optional(), audience: audienceSchema, variables: variables.optional() }).strict();
const inputSchema = z.object({
  name: z.string().trim().min(1).max(200), templateId: z.string().uuid(), template: seenTemplate, audience: audienceSchema, variables,
  /** An admin confirms that the approved text of a promotional template itself says how to stop (the operator's own way). */
  optOutInText: z.boolean().optional(),
  scheduledAt: z.string().datetime({ offset: true }).optional(),
  sendWindow: sendWindowSchema.nullish(),
  /** One id per wizard session: a repeated create with it returns the campaign already created. */
  clientRequestId: z.string().uuid().optional(),
}).strict();

function refuse(code: string, message: string, status = 400): never { throw new AuthError(message, status, code); }
function invalid(message: string): never { refuse('campaign_input', message); }

interface Template { id: string; body: string; variables: SmsVariable[]; url_host: string | null; category: SmsCategory; is_code: boolean; tested: boolean; archived: boolean }

/** The template of this workspace, locked against a change until the campaign is stored. */
async function usableTemplate(tx: TenantTransaction, accountId: string, id: string, seen?: StoredTemplate): Promise<Template> {
  const [template] = await tx.$queryRaw<Template[]>`SELECT id::text AS id, body, variables, url_host, category, is_code, tested_at IS NOT NULL AS tested, archived_at IS NOT NULL AS archived
    FROM sms_templates WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR SHARE`;
  if (!template) refuse('sms_template_not_found', 'SMS template unavailable', 404);
  if (template.archived) refuse('sms_template_archived', 'This SMS template is archived; choose another one', 409);
  if (template.is_code) refuse('sms_template_code', 'A template for one-time codes cannot be sent as a campaign');
  if (!template.tested) refuse('sms_template_untested', 'Send a test SMS with this template first', 409);
  if (seen && templateText(seen) !== templateText(template)) refuse('template_changed', 'The text of this SMS template has changed; read it again before you send', 409);
  return template;
}

/** Every mapping belongs to a variable of the template, and the values that are the same for everybody fit their DLT tag. */
function checkMappings(template: Template, input: { variables: Record<string, SmsMapping>; audience: CampaignInput['audience'] }): void {
  const names = template.variables.map((v) => v.name);
  if (Object.keys(input.variables).length !== names.length || names.some((name) => !Object.hasOwn(input.variables, name)))
    invalid('Give a value for every variable of the SMS template');
  const columns = new Set((input.audience.csvContacts ?? []).flatMap((row) => Object.keys(row.values ?? {})));
  for (const v of template.variables) {
    const mapping = input.variables[v.name];
    const fits = (value: string, byCustomer: string[] = []) => {
      try { renderSms({ body: `{#${v.tag}#}`, variables: [v], url_host: template.url_host }, { [v.name]: value }, byCustomer); } catch (error) {
        if (!(error instanceof SmsRenderError)) throw error;
        refuse(error.code, `The value of "${v.name}" cannot be used in this SMS template`);
      }
    };
    if (mapping.type === 'static') fits(mapping.value);
    else if (mapping.type === 'stop_link') {
      if (v.tag !== 'url') invalid(`The stop link needs a {#url#} variable; "${v.name}" is not one`);
      // Its web address must be the one the template was approved for, or every SMS would be refused.
      if (new URL(appOrigin()).hostname !== template.url_host) refuse('sms_stop_link_host', 'The web address of the stop link is not the one of this template');
    } else {
      if (mapping.type === 'csv_column' && !columns.has(mapping.value)) invalid(`The CSV has no "${mapping.value}" column; map that variable again`);
      if (mapping.fallback) fits(mapping.fallback, [v.name]);
    }
  }
}

/** The mappings as paramsSql and missingSql read them; a stop link is made at the send, so its frozen value stays empty. */
const frozen = (mappings: Record<string, SmsMapping>): CampaignInput['variables'] =>
  Object.fromEntries(Object.entries(mappings).map(([name, m]) => [name, m.type === 'stop_link' ? { type: 'static', value: '' } : m]));

/** SQL: why the contact `c` is left out, or NULL. The same number rule as contactIndianMobile. */
function leftOutSql(category: SmsCategory, phone: Prisma.Sql, missing: Prisma.Sql | null): Prisma.Sql {
  return Prisma.sql`COALESCE(${smsRefusalSql(Prisma.sql`${category}::text`)}, CASE WHEN COALESCE(${phone}, '') !~ '^91[6-9][0-9]{9}$' THEN 'no_phone'
    WHEN ${missing ?? Prisma.sql`false`} THEN 'missing_value' END)`;
}

export const SMS_LEFT_OUT = ['no_consent', 'opted_out', 'contact_blocked', 'no_phone', 'missing_value'] as const;
export interface SmsAudienceCount {
  /** People of the audience, those left out included. */
  total: number;
  /** Who would get it. */
  sendable: number;
  left_out: Record<(typeof SMS_LEFT_OUT)[number], number>;
  /** More people would get it than one campaign may have: the create refuses it. */
  over_limit: boolean;
  /** The workspace's own SMS limit per day (India time). Null without a connection. */
  daily_limit: number | null;
  /** The part of it that campaigns may use; a larger campaign goes on the next day. Null without a connection. */
  campaign_daily_limit: number | null;
}

export async function countSmsAudience(scope: TenantContext, raw: unknown): Promise<SmsAudienceCount> {
  const parsed = estimateSchema.safeParse(raw);
  if (!parsed.success) invalid('Invalid audience');
  const { audience, templateId, template: seen, variables: mappings } = parsed.data;
  const accountId = scope.accountId;
  return withTenant(scope, async (tx) => {
    const template = await usableTemplate(tx, accountId, templateId, seen);
    if (mappings) checkMappings(template, { variables: mappings, audience });
    const missing = mappings ? missingSql(accountId, { variables: frozen(mappings) }, template.variables.map((v) => v.name)) : null;
    let source: { from: Prisma.Sql; where: Prisma.Sql };
    if (audience.type === 'csv') {
      // Read-only: a number without a contact counts as the new contact it would become.
      const { sendRows } = csvSendRows(audience);
      source = {
        from: Prisma.sql`jsonb_to_recordset(${JSON.stringify(sendRows)}::jsonb) AS x(phone text, vals jsonb) LEFT JOIN contacts c ON c.account_id=${accountId}::uuid AND c.phone_normalized=x.phone`,
        where: Prisma.join([Prisma.sql`true`, ...sendableConditions(accountId, audience, 'sms').map((sql) => Prisma.sql`(c.id IS NULL OR ${sql})`)], ' AND '),
      };
    } else source = await audienceSource(tx, scope, { audience }, 'sms');
    const phone = audience.type === 'csv' ? Prisma.sql`x.phone` : Prisma.sql`c.phone_normalized`;
    const rows = await tx.$queryRaw<{ reason: (typeof SMS_LEFT_OUT)[number] | null; n: number }[]>(Prisma.sql`SELECT reason, count(*)::int AS n FROM (
      SELECT ${leftOutSql(template.category, phone, missing)} AS reason FROM ${source.from} WHERE ${source.where}) people GROUP BY reason`);
    const count = (reason: string | null) => rows.find((row) => row.reason === reason)?.n ?? 0;
    const total = rows.reduce((sum, row) => sum + row.n, 0), sendable = count(null);
    const [connection] = await tx.$queryRaw<{ daily_limit: number }[]>`SELECT daily_limit FROM sms_connections WHERE account_id=${accountId}::uuid`;
    const daily = connection?.daily_limit ?? null;
    return { total, sendable, left_out: Object.fromEntries(SMS_LEFT_OUT.map((r) => [r, count(r)])) as SmsAudienceCount['left_out'],
      over_limit: sendable > CAMPAIGN_LIMITS.recipients, daily_limit: daily, campaign_daily_limit: daily === null ? null : smsCampaignDailyLimit(daily) };
  }, getWorkerPrisma());
}

/** Creates an SMS campaign, now or for later. `recipients`: who gets it; the people left out are not stored. */
export async function createSmsBroadcast(scope: TenantContext, raw: unknown, now = new Date()): Promise<{ id: string; recipients: number; duplicate?: true }> {
  if (!smsCampaignsEnabled()) refuse('sms_off', 'SMS campaigns are not available', 404);
  if (!scope.userId || !scope.role || !hasMinRole(scope.role, 'agent')) throw new ForbiddenError('Campaign creation requires an agent role');
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) invalid('Invalid SMS campaign');
  const input = parsed.data, { audience } = input, { accountId, userId } = scope;
  const csv = audience.type === 'csv';
  if (!csv && audience.allowDuplicates) invalid('Duplicates can only be allowed for a CSV audience');
  if (csv && audience.consentConfirmed !== true) invalid('Confirm that these people agreed to get SMS from you');
  if (!csv && audience.consentConfirmed) invalid('Consent is confirmed only for a CSV audience');
  return withTenant(scope, async (tx) => {
    const role = await memberAreaRole(tx, accountId, userId!, 'campaigns');
    if (!role || !hasMinRole(role, 'agent')) throw new ForbiddenError('Campaign creation requires an active agent membership');
    if (!(await can(tx, { accountId, role, memberId: userId! }, 'campaigns.send'))) throw new ForbiddenError('This feature is turned off for your role');
    const again = async () => {
      const existing = await existingCampaign(tx, accountId, input.clientRequestId);
      if (!existing) return null;
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT total_recipients::int AS n FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${existing.id}::uuid`;
      return { ...existing, recipients: n };
    };
    const existing = await again();
    if (existing) return existing;
    // After the look-up: "Try again" may come when the chosen time has passed, and the campaign is there already.
    const scheduledAt = parseSchedule(input.scheduledAt, now);
    await requireSendingAllowed(tx, accountId);
    await requireFeature(tx, accountId, 'broadcasts');
    await requireFeature(tx, accountId, 'sms');
    if (scheduledAt) await requireFeature(tx, accountId, 'campaign_scheduling');
    const [connection] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM sms_connections WHERE account_id=${accountId}::uuid`;
    if (connection?.status !== 'active') refuse('sms_not_connected', 'Connect your SMS provider in Settings first', 409);
    const template = await usableTemplate(tx, accountId, input.templateId, input.template);
    checkMappings(template, input);
    const names = template.variables.map((v) => v.name);
    if (template.category === 'promotional' && !Object.values(input.variables).some((m) => m.type === 'stop_link')) {
      if (!input.optOutInText || !hasMinRole(role, 'admin'))
        refuse('sms_opt_out_missing', 'A promotional SMS must say how to stop: use the stop link, or let an admin confirm that the approved text says it');
    }
    await assertOwnedIds(tx, accountId, 'tags', [...(audience.tagIds ?? []), ...(audience.excludeTagIds ?? [])]);
    await assertOwnedIds(tx, accountId, 'custom_fields', [...Object.values(input.variables).flatMap((m) => (m.type === 'custom_field' ? [m.value] : [])),
      ...(audience.customField ? [audience.customField.fieldId] : [])]);
    const { from, where, order, frozen: { skipIfFormCompleted } } = await audienceSource(tx, scope, { audience }, 'sms');
    const values = { variables: frozen(input.variables) };
    const { csvContacts: _csv, ...audienceFilter } = audience;
    void _csv;
    const stored = { ...input.variables, [SMS_TEMPLATE_KEY]: { body: template.body, variables: template.variables, category: template.category } };
    const window = input.sendWindow ? { ...input.sendWindow, timeZone: await workspaceTimezone(tx, accountId) } : null;
    if (template.category === 'promotional' && promoSmsNeverOpen(scheduledAt ?? now, await loadActiveSendGuard(accountId, tx), window))
      refuse('sms_never_open', 'Promotional SMS go out from 10:00 to 21:00 India time only, and your quiet hours or send window never leave a time for it', 409);
    // template_name stays empty: no WhatsApp template can have that name, so in a release that knows no SMS campaigns Meta refuses every send.
    const [created] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,template_variables,audience_filter,
        status,scheduled_at,total_recipients,channel,sms_template_id,client_request_id,skip_recent_days,send_window_start,send_window_end,send_window_time_zone,csv_consent_user_id,csv_consent_at)
      VALUES(${accountId}::uuid,${userId}::uuid,${input.name},'','en_US',${JSON.stringify(stored)}::jsonb,${JSON.stringify({ ...audienceFilter, ...(skipIfFormCompleted && { skipIfFormCompleted }) })}::jsonb,
        ${scheduledAt ? 'scheduled' : 'sending'},${scheduledAt},0,'sms',${template.id}::uuid,${input.clientRequestId ?? null}::uuid,${audience.skipRecentDays ?? 0}::smallint,
        ${window?.start ?? null}::smallint,${window?.end ?? null}::smallint,${window?.timeZone ?? null},${csv ? userId : null}::uuid,${csv ? now : null}::timestamptz)
      ON CONFLICT (account_id,client_request_id) DO NOTHING RETURNING id::text AS id`;
    // A concurrent create with the same request id waited on the unique index: it returns the winner's campaign.
    if (!created) return (await again()) ?? refuse('campaign_conflict', 'Campaign could not be created; try again', 409);
    const id = created.id;
    const total = await tx.$executeRaw(Prisma.sql`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params)
      SELECT ${accountId}::uuid,${id}::uuid,c.id,'pending',${paramsSql(accountId, values, names, true)}
      FROM ${from} WHERE ${where} AND ${leftOutSql(template.category, Prisma.sql`c.phone_normalized`, missingSql(accountId, values, names))} IS NULL
      ORDER BY ${order} LIMIT ${CAMPAIGN_LIMITS.recipients + 1}`);
    if (!total) refuse('sms_nobody', 'Nobody in this audience can get this SMS');
    if (total > CAMPAIGN_LIMITS.recipients) invalid(`Campaigns support at most ${CAMPAIGN_LIMITS.recipients.toLocaleString('en')} recipients`);
    if (total * names.length > CAMPAIGN_LIMITS.parameterCells) invalid('This audience is too large for this many template variables; narrow the audience');
    // An SMS is not a message of the plan (messages_monthly): the workspace pays its own provider.
    await requireWithinLimit(tx, accountId, 'campaign_recipients', total);
    await tx.$executeRaw`UPDATE broadcasts SET total_recipients=${total} WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    if (template.category === 'promotional' && input.optOutInText)
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${accountId}::uuid,${userId}::uuid,'campaigns.sms_opt_out_in_text',${id},${JSON.stringify({ broadcast_id: id, template_id: template.id })}::jsonb)`;
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      VALUES('broadcast.dispatch',${accountId}::uuid,${JSON.stringify({ broadcastId: id, scope: 'pending' })}::jsonb,${`broadcast:${id}:initial`},${scheduledAt ?? now})`;
    return { id, recipients: total };
  }, getWorkerPrisma());
}

export interface SmsPassResult {
  sent: number;
  failed: number;
  /** People still pending when the pass ended. */
  remaining: number;
  /** A member paused or cancelled the campaign, or its send window closed. */
  stopped: boolean;
  /** The provider takes no more for a moment. */
  throttled: boolean;
  /** Outside the promotional or quiet hours, or over today's limit: when to go on. */
  heldUntil: Date | null;
  /** Everybody would be refused for this reason: the campaign pauses. */
  halted: { code: SmsReasonCode | 'template_changed' | 'template_untested'; reason: SmsPauseReason } | null;
  /** The bad answers in a row at the end of the pass. The next pass goes on counting: with a timeout each, five do not fit in one. */
  streak: Streak | null;
  /** Reports count for SMS sent from here on (the database's time): the start of the campaign or its last resume. */
  since: string;
}

/** 00:00 tomorrow, India time: when today's limit starts again (sendSms counts by the same day). */
function indiaMidnight(now: Date): Date {
  const offset = 330 * 60_000, day = 86_400_000;
  return new Date((Math.floor((now.getTime() + offset) / day) + 1) * day - offset);
}

type StoredTemplate = Pick<Template, 'body' | 'variables' | 'category'>;
const templateText = (t: StoredTemplate) => JSON.stringify([t.body, t.category, t.variables.map((v) => [v.name, v.tag])]);

/** One worker pass over the pending people of an SMS campaign. The caller holds the delivery lock and settles the campaign. */
export async function deliverSmsBroadcast(accountId: string, broadcastId: string, options: {
  assertLease: () => void;
  shouldStop?: () => Promise<boolean>;
  /** Epoch ms. Once passed (after at least one person) the pass ends. */
  deadline?: number;
  /** Waits for the connection's next slot; tests replace it. */
  pace?: (intervalMs: number) => Promise<void>;
  /** From the pass before this one. */
  streak?: Streak | null;
  since?: string | null;
}): Promise<SmsPassResult> {
  const { campaign, rows, pending, since, refused } = await smsWorkerTx(accountId, async (tx) => {
    const [campaign] = await tx.$queryRaw<(Template & { stored: Record<string, SmsMapping> & { [SMS_TEMPLATE_KEY]: StoredTemplate }; provider: SmsProvider | null; audience: unknown })[]>`
      SELECT b.template_variables AS stored, b.audience_filter AS audience, t.id::text AS id, t.body, t.variables, t.url_host, t.category, t.is_code, t.tested_at IS NOT NULL AS tested, t.archived_at IS NOT NULL AS archived,
        (SELECT s.provider FROM sms_connections s WHERE s.account_id=b.account_id) AS provider
      FROM broadcasts b LEFT JOIN sms_templates t ON t.account_id=b.account_id AND t.id=b.sms_template_id
      WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND b.channel='sms'`;
    const people = Prisma.sql`FROM broadcast_recipients WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='pending' AND outcome_uncertain_at IS NULL`;
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n ${people}`;
    // A wake-up from before a resume still carries the old start. Every resume queues the campaign's first job again, so that one's time counts too.
    const [{ since }] = await tx.$queryRaw<{ since: string }[]>`SELECT to_jsonb(GREATEST(COALESCE(${options.since ?? null}::timestamptz, now()),
      (SELECT LEAST(run_at, now()) FROM jobs WHERE tenant_id=${accountId}::uuid AND dedupe_key=${`broadcast:${broadcastId}:initial`}))) #>> '{}' AS since`;
    // The newest reports, without refusals that are about one person only.
    const reports = await tx.$queryRaw<{ code: SmsReasonCode | null }[]>`SELECT CASE WHEN status='failed' THEN reason_code END AS code FROM sms_messages
      WHERE account_id=${accountId}::uuid AND source='campaign' AND source_ref=${broadcastId}::uuid AND provider_message_id IS NOT NULL AND status IN ('delivered', 'failed')
        AND dispatched_at >= ${since}::timestamptz AND (status='delivered' OR reason_code <> ALL(${[...ABOUT_THE_PERSON]}::text[]))
      ORDER BY settled_at DESC, id LIMIT ${SMS_REPORT_STOP_AFTER}`;
    const code = reports[0]?.code ?? null;
    const refused = code && SMS_CAMPAIGN_FAULTS.includes(code) && reports.length === SMS_REPORT_STOP_AFTER && reports.every((r) => r.code === code) ? code : null;
    return { campaign, since, refused, pending: n, rows: await tx.$queryRaw<{ id: string; retry_generation: number }[]>`SELECT id::text AS id, retry_generation ${people} ORDER BY created_at, id LIMIT ${SMS_PASS_MAX}` };
  });
  const result: SmsPassResult = { sent: 0, failed: 0, remaining: pending, stopped: false, throttled: false, heldUntil: null, halted: null, streak: options.streak ?? null, since };
  if (!campaign || !rows.length) return result;
  if (refused) return { ...result, halted: { code: refused, reason: SMS_PAUSE_REASONS[refused] ?? null } };
  const template = campaign.stored[SMS_TEMPLATE_KEY];
  if (!campaign.id || campaign.archived) return { ...result, halted: { code: 'template_archived', reason: 'template_unavailable' } };
  if (!campaign.tested) return { ...result, halted: { code: 'template_untested', reason: 'template_unavailable' } };
  // The frozen values belong to the text as it was. A changed one was never shown to the member who started the campaign.
  if (templateText(campaign) !== templateText(template)) return { ...result, halted: { code: 'template_changed', reason: 'template_changed' } };
  if (!campaign.provider) return { ...result, halted: { code: 'not_connected', reason: 'token_invalid' } };
  const promotional = campaign.category === 'promotional', recheck = storedRecheck(campaign.audience);
  const guard = promotional ? await loadActiveSendGuard(accountId) : null;
  const intervalMs = smsIntervalMs(campaign.provider);
  // Only what a member typed, or uploaded themselves, was not chosen by the customer.
  const customerValues = campaign.variables.map((v) => v.name).filter((name) => !['static', 'csv_column', 'stop_link'].includes(campaign.stored[name].type));

  /** Everything that can hold this one person back before their SMS row exists, and then the row. */
  const prepare = (rowId: string, generation: number) => smsWorkerTx(accountId, async (tx) => {
    const [person] = await tx.$queryRaw<{ contact_id: string | null; phone: string | null; params: unknown }[]>`
      SELECT c.id::text AS contact_id, c.phone_normalized AS phone, r.template_params AS params FROM broadcast_recipients r
      LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
      WHERE r.account_id=${accountId}::uuid AND r.id=${rowId}::uuid AND r.status='pending' AND r.outcome_uncertain_at IS NULL`;
    if (!person) return { kind: 'gone' } as const;
    const key = broadcastIntentKey(broadcastId, rowId, 'sms', generation);
    // Backlog 180: made for people who had not completed a form, and this one has since. As in deliverBroadcast.
    const refusal = recheck && await recheckRefusal(tx, accountId, { recipientId: rowId, recheck, intentKeys: [key] });
    if (refusal) {
      await tx.$executeRaw`UPDATE broadcast_recipients SET status='failed', error_message=${refusal.message}, error_code=${refusal.code}::int
        WHERE account_id=${accountId}::uuid AND id=${rowId}::uuid AND status='pending'`;
      return { kind: 'skipped' } as const;
    }
    const now = new Date(), number = contactIndianMobile(person.phone);
    let reserved = false;
    if (promotional) {
      const until = promoSmsHoldUntil(now, guard, number);
      if (until) return { kind: 'held', until } as const;
      // The same weekly limit as WhatsApp marketing: one ledger for both.
      const verdict = await checkSendGuard({ accountId, contactId: person.contact_id, phone: number, category: 'MARKETING', key: broadcastGuardKey(broadcastId, rowId),
        source: 'campaign', now, guard, tx });
      if (verdict.kind === 'hold') return { kind: 'held', until: verdict.until } as const;
      if (verdict.kind === 'skip') {
        await tx.$executeRaw`UPDATE broadcast_recipients SET status='failed', error_message=${MARKETING_LIMIT_SKIP_MESSAGE}, error_code=NULL
          WHERE account_id=${accountId}::uuid AND id=${rowId}::uuid AND status='pending'`;
        return { kind: 'skipped' } as const;
      }
      reserved = verdict.reserved;
    }
    const params = Array.isArray(person.params) ? person.params : [], values: Record<string, unknown> = {};
    for (const [i, { name }] of campaign.variables.entries())
      values[name] = campaign.stored[name].type !== 'stop_link' ? params[i] : person.contact_id ? await smsStopLink(tx, accountId, person.contact_id) : '';
    // An earlier try that ended without the provider having it is opened again. sendSms reads the intent first, so an unclear one stays unclear.
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO sms_messages(account_id, contact_id, template_id, source, source_ref, intent_key)
      VALUES(${accountId}::uuid, ${person.contact_id}::uuid, ${campaign.id}::uuid, 'campaign', ${broadcastId}::uuid, ${key})
      ON CONFLICT (account_id, intent_key) DO UPDATE SET status='queued', reason_code=NULL, provider_code=NULL, settled_at=NULL
        WHERE sms_messages.status IN ('failed', 'skipped') AND sms_messages.provider_message_id IS NULL
      RETURNING id::text AS id`;
    const [message] = row ? [row] : await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM sms_messages WHERE account_id=${accountId}::uuid AND intent_key=${key}`;
    return { kind: 'send', messageId: message.id, values, reserved, number } as const;
  });

  for (const { id: rowId, retry_generation } of rows) {
    await (options.pace ?? ((ms: number) => paceSms(accountId, ms)))(intervalMs);
    // Pause, "Cancel remaining" and the send window are read before every send, after the wait for the slot.
    if (await options.shouldStop?.()) return { ...result, stopped: true };
    if (result.sent + result.failed > 0 && options.deadline !== undefined && Date.now() >= options.deadline) return result;
    options.assertLease();
    const next = await prepare(rowId, retry_generation);
    if (next.kind === 'held') return { ...result, heldUntil: next.until };
    if (next.kind !== 'send') {
      result.remaining--;
      if (next.kind === 'skipped') result.failed++;
      continue;
    }
    // The weekly slot goes back only when nothing was sent for certain.
    const giveBack = async () => { if (next.reserved) await releaseSendGuard(accountId, broadcastGuardKey(broadcastId, rowId)); };
    try {
      // "Another turn is left": a throttled SMS stays queued and this campaign tries it again after a pause.
      await sendSms({ accountId, messageId: next.messageId, values: next.values, customerValues }, { attempts: 1, maxAttempts: 2 });
    } catch (error) {
      if (error instanceof JobHeldError) { await giveBack(); return { ...result, heldUntil: error.until }; }
      if (error instanceof SmsRefusedError && error.code === 'rate_limited') { await giveBack(); return { ...result, throttled: true }; }
      // Unclear: the row says so, or a delivery report has settled it meanwhile. Anything else is our own error: the job tries again.
      if (!(error instanceof UncertainDispatchError)) throw error;
    }
    const outcome = await smsWorkerTx(accountId, (tx) => settleSmsRecipient(tx, accountId, next.messageId));
    if (!outcome) throw new Error('Campaign SMS row missing');
    if (outcome.status === 'skipped' || outcome.status === 'failed') await giveBack();
    if (outcome.waits) {
      const code = outcome.reason;
      if (code !== 'daily_limit') return { ...result, halted: { code: code ?? 'internal_error', reason: (code && SMS_PAUSE_REASONS[code]) ?? null } };
      const midnight = indiaMidnight(new Date());
      return { ...result, heldUntil: (promotional && promoSmsHoldUntil(midnight, guard, next.number)) || midnight };
    }
    result.remaining--;
    if (outcome.status === 'accepted' || outcome.status === 'delivered') { result.sent++; result.streak = null; continue; }
    result.failed++;
    const code = outcome.status === 'unclear' ? 'outcome_unknown' : outcome.status === 'failed' ? outcome.reason : null;
    // One that never reached the provider says nothing about it.
    if (!code || (code !== 'outcome_unknown' && !(SMS_PROVIDER_CODES as readonly string[]).includes(code))) continue;
    result.streak = ABOUT_THE_PERSON.includes(code) ? null : { code, n: result.streak?.code === code ? result.streak.n + 1 : 1 };
    if (result.streak && result.streak.n >= SMS_STOP_AFTER && result.remaining > 0) return { ...result, halted: { code, reason: null } };
  }
  return result;
}

const PAUSE_TEXT: Record<Exclude<SmsPauseReason, null>, string> = {
  token_invalid: 'The SMS provider did not accept your account or key. Check the connection in Settings > SMS.',
  payment_issue: 'The SMS provider reports no balance, or an account that is not ready.',
  template_unavailable: 'Its SMS template or sender cannot be used now: it is archived, needs a new test SMS, or is not registered.',
  template_changed: 'Its SMS template was changed after the campaign was made. Create the campaign again.',
};

/** For a pause without a pause_reason of its own (broadcasts_pause_reason_check has none for these). */
const PAUSE_CODE_TEXT: Partial<Record<string, string>> = {
  outcome_unknown: `The SMS provider gave no clear answer for ${SMS_STOP_AFTER} people in a row. Check those people on the campaign page, then resume it.`,
  rate_limited: 'The SMS provider took no more SMS for about an hour. Resume the campaign later.',
  template_mismatch: 'The operator refuses its SMS: the text does not match the approved DLT template. Correct the DLT template ID or the registration with your operator, send a test SMS, then resume the campaign. If the text itself must change, create a new campaign.',
  dlt_blocked: 'The operator refuses its SMS because of the DLT registration. Correct it with your operator, then resume the campaign.',
  not_in_plan: 'Your plan does not include SMS.',
  blocked: 'The address of the SMS provider cannot be used at the moment.',
  internal_error: 'Something went wrong on our side.',
};
/** Pauses that need no notice: our own switch, and a workspace on hold, whose admins are told about that itself. */
const SILENT: readonly string[] = ['sms_off', 'workspace_paused'];

/** Pauses a campaign the system cannot go on with; the people not sent to yet stay pending. Admins are told, except as in SILENT. */
async function pauseSmsCampaign(accountId: string, broadcastId: string, code: string, reason: SmsPauseReason): Promise<void> {
  await smsWorkerTx(accountId, async (tx) => {
    // The same refusal for so many people is not about them, so "Retry failed" may take them. Only refusals of the call itself: nothing was sent.
    if ((SMS_PROVIDER_CODES as readonly string[]).includes(code)) await tx.$executeRaw`UPDATE broadcast_recipients r SET error_code=NULL FROM sms_messages m
      WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='failed' AND r.outcome_uncertain_at IS NULL AND r.error_code=${SMS_PROVIDER_REFUSED_CODE}::int
        AND m.account_id=r.account_id AND m.source='campaign' AND m.source_ref=r.broadcast_id AND split_part(m.intent_key, ':', 3)=r.id::text
        AND m.status='failed' AND m.reason_code=${code} AND m.provider_message_id IS NULL`;
    const [paused] = await tx.$queryRaw<{ name: string | null; paused_at: Date }[]>`UPDATE broadcasts SET status='paused', paused_at=now(), pause_reason=${reason}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND status IN ('sending', 'scheduled') RETURNING name, paused_at`;
    if (!paused) return;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,NULL,'campaigns.paused_by_sms',${broadcastId},${JSON.stringify({ broadcast_id: broadcastId, reason: code })}::jsonb)`;
    const why = reason ? PAUSE_TEXT[reason] : PAUSE_CODE_TEXT[code] ?? `The SMS provider refused ${SMS_STOP_AFTER} people in a row for the same reason. See the reason on the campaign page.`;
    if (!SILENT.includes(code)) await createNotification(tx, { accountId, userIds: await workspaceAdmins(tx, accountId), event: 'number_quality', title: 'SMS campaign paused',
      body: `"${paused.name?.trim().slice(0, 120) || 'Your campaign'}" paused. ${why} The people not sent to yet stay pending.`,
      link: `/broadcasts/${broadcastId}`, dedupeKey: `campaign-halt:sms:${broadcastId}:${paused.paused_at.getTime()}` });
  });
  console.warn('[worker] SMS campaign paused', { broadcastId, code });
}

/** People "Retry failed" puts back per transaction: the campaign's counts move once per person, each time slower than the last. */
const SMS_RETRY_GROUP = 2_000;

/**
 * "Retry failed": the people the provider never got go back to pending, once per request, and those it refused for the campaign's own fault. A
 * value that does not fit, missing consent, an opt-out, a block, a refusal of the person or a failed delivery is final for the campaign, and an unclear person waits for review. An SMS the provider took and the
 * operator then refused has a used send record, so that person gets a new one, as prepareFailedRetry does; never while a send record of theirs
 * is open: that SMS may have gone out, whatever a report about an earlier try said.
 *
 * In groups, each in its own transaction, under the delivery lock, so nothing is sent in between. The request is marked as done with the last
 * group: after a crash, or beside a second press, the next run takes whoever is still failed, and nobody who is pending already.
 */
export async function reopenFailedSmsPeople(accountId: string, broadcastId: string, retryId: string, assertLease: () => void, group = SMS_RETRY_GROUP): Promise<void> {
  const prefix = `${accountId}:broadcast:${broadcastId}:`;
  for (let full = true; full;) {
    assertLease();
    full = await smsWorkerTx(accountId, async (tx) => {
      // The campaign first, as "Cancel remaining" does; a cancelled one gets nobody back.
      const open = await tx.$queryRaw<unknown[]>`SELECT 1 FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid
        AND status<>'cancelled' AND retry_request_id IS DISTINCT FROM ${retryId}::uuid FOR UPDATE`;
      if (!open.length) return false;
      const reopened = await tx.$executeRaw`WITH people AS MATERIALIZED (
          SELECT id FROM broadcast_recipients
          WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='failed' AND outcome_uncertain_at IS NULL
            AND (error_code IS NULL OR error_code NOT IN (${Prisma.join([...FINAL_RECIPIENT_CODES])}))
            AND id::text NOT IN (SELECT split_part(substr(idempotency_key, ${prefix.length + 1}::int), ':', 1) FROM outbound_intents
              WHERE account_id=${accountId}::uuid AND idempotency_key LIKE ${likePrefix(prefix)} AND status IN ('pending', 'dispatching', 'unknown'))
          LIMIT ${group}
        ), refused AS MATERIALIZED (
          SELECT split_part(intent_key, ':', 3) AS person FROM sms_messages
          WHERE account_id=${accountId}::uuid AND source='campaign' AND source_ref=${broadcastId}::uuid
          GROUP BY 1 HAVING bool_and(status IN ('failed', 'skipped')) AND bool_or(status='failed' AND provider_message_id IS NOT NULL))
        UPDATE broadcast_recipients SET status='pending', error_message=NULL, error_code=NULL, sent_at=NULL,
          retry_generation=retry_generation + CASE WHEN id::text IN (SELECT person FROM refused) THEN 1 ELSE 0 END
        WHERE account_id=${accountId}::uuid AND id IN (SELECT id FROM people)`;
      if (reopened < group) await tx.$executeRaw`UPDATE broadcasts SET retry_request_id=${retryId}::uuid WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
      return reopened >= group;
    });
  }
}

function storedStreak(value: unknown): Streak | null {
  const { code, n } = (value ?? {}) as Partial<Streak>;
  return typeof code === 'string' && Number.isInteger(n) && n! > 0 ? { code, n: n! } : null;
}

const storedSince = (value: unknown): string | null => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);

/** One broadcast.dispatch job of an SMS campaign, under the delivery lock. */
export async function runSmsBroadcastPass(accountId: string, broadcastId: string, job: { id: string; payload: Record<string, unknown> },
  options: { assertLease: () => void; shouldStop: () => Promise<boolean>; deadline: number }): Promise<void> {
  // Switched off: nothing is lost, everybody not sent to yet stays pending until a member resumes.
  if (!smsCampaignsEnabled()) return pauseSmsCampaign(accountId, broadcastId, 'sms_off', null);
  if (!(await claimBroadcastStart(accountId, broadcastId))) return;
  if (job.payload.scope !== 'pending' && typeof job.payload.retryId === 'string') await reopenFailedSmsPeople(accountId, broadcastId, job.payload.retryId, options.assertLease);
  const throttles = Number.isInteger(job.payload.throttles) ? job.payload.throttles as number : 0;
  const pass = await deliverSmsBroadcast(accountId, broadcastId, { ...options, streak: storedStreak(job.payload.streak), since: storedSince(job.payload.since) });
  const payload = { broadcastId, scope: 'pending', since: pass.since, ...(pass.streak ? { streak: { ...pass.streak } } : {}) };
  if (pass.halted) return pauseSmsCampaign(accountId, broadcastId, pass.halted.code, pass.halted.reason);
  if (pass.stopped) { await requeueForSendWindow(accountId, broadcastId, payload, job.id); return; }
  if (pass.heldUntil) return queueCampaignWakeUp({ accountId, broadcastId, scope: 'pending', payload, jobId: job.id, until: pass.heldUntil, held: [] });
  if (pass.throttled) {
    const next = pass.sent > 0 ? 1 : throttles + 1;
    // About an hour without progress. There is no next job, so it pauses and the admins are told; a member can resume it.
    if (next > MAX_THROTTLE_RETRIES) return pauseSmsCampaign(accountId, broadcastId, 'rate_limited', null);
    await enqueueJob('broadcast.dispatch', { ...payload, throttles: next }, { tenantId: accountId, runAt: new Date(Date.now() + throttleDelayMs(next)), dedupeKey: `broadcast:${broadcastId}:throttled:${job.id}` });
    return;
  }
  // The next pass starts after this one gave the delivery lock back.
  if (pass.remaining > 0) {
    await enqueueJob('broadcast.dispatch', payload, { tenantId: accountId, runAt: new Date(Date.now() + 2_000), requeueCompleted: true, dedupeKey: `broadcast:${broadcastId}:next:${job.id}` });
    return;
  }
  await finalizeBroadcastStatus(createAdminClient({ accountId, role: 'owner' }), broadcastId);
}
