/**
 * Backlog 186: which submissions of a form the team is told about, for WhatsApp forms and web forms alike (FORM_ALERTS_ENABLED).
 * A form has a switch for every submission and, apart from it, a rating question with a limit. One submission gives one alert: the
 * low rating one when it applies. All go through the automation_notice setting, as the web form and ad lead alerts always did, and
 * name the form only, never the person or an answer (a member who turned on push previews sees the name of the chat's contact).
 */
import { Prisma } from '@prisma/client';
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { createNotification, MAX_NOTIFICATION_RECIPIENTS } from '@/lib/inbox/notify';
import { conversationLink } from '@/lib/notifications/emit';
import { formAlertsEnabled } from './alerts-flag';
import { normaliseFormDefinition } from './definition';
import { formInputFields } from './flow-json';
import type { FormAnswer, FormAnswers } from './responses';
import type { FormDefinition, FormField } from './types';

/** At most this many alerts of one kind in a workspace in an hour; the answers are all kept and listed. */
export const FORM_ALERT_HOURLY_CAP = 30;
export const RATING_MAX = 100;

/** The number an option starts with ("2 stars", "4,5 stars", "5 - Very good"); null when it has none. */
const optionNumber = (title: string): number | null => {
  const match = /^\s*(\d{1,3}(?:[.,]\d{1,2})?)(?!\d)/.exec(title);
  return match ? Number(match[1].replace(',', '.')) : null;
};

/** The questions a rating can be read from: a number, or one choice whose options all start with a number. */
export function ratingFields(definition: FormDefinition): FormField[] {
  return formInputFields(definition).filter((f) => f.type === 'number'
    || ((f.type === 'radio' || f.type === 'dropdown') && !!f.options?.length && f.options.every((o) => optionNumber(o.title) !== null)));
}

/** The rating in an answer, or null (not answered, not a number, or the question is gone or changed since). */
export function ratingOf(definition: FormDefinition, fieldId: string, answers: FormAnswers): number | null {
  const field = ratingFields(definition).find((f) => f.id === fieldId);
  const answer: FormAnswer | undefined = answers[fieldId];
  if (!field || (typeof answer !== 'string' && typeof answer !== 'number')) return null;
  if (field.type !== 'number') {
    const option = field.options?.find((o) => o.id === answer);
    return option ? optionNumber(option.title) : null;
  }
  // "4,5" is 4.5, as many languages write it; "1,000" could be a thousand, so it is no rating.
  const text = String(answer).trim().replace(/^(-?\d+),(\d{1,2})$/, '$1.$2');
  const value = text === '' ? NaN : Number(text);
  return Number.isFinite(value) ? value : null;
}

interface AlertRow { alert_on: boolean; alert_rating_field: string | null; alert_rating_max: number | null; definition: unknown }

/** What a submission is worth telling: a low rating before "filled in"; null for nothing. */
export function formAlertKind(form: AlertRow, answers: FormAnswers): 'low' | 'filled' | null {
  if (form.alert_rating_field !== null && form.alert_rating_max !== null) {
    const rating = ratingOf(normaliseFormDefinition(form.definition), form.alert_rating_field, answers);
    if (rating !== null && rating <= form.alert_rating_max) return 'low';
  }
  return form.alert_on ? 'filled' : null;
}

/** Alerts with this dedupe prefix in the last hour, over all three channels: a member may have in-app off and email or push on. */
export async function alertsLastHour(tx: TenantTransaction, accountId: string, userIds: string[], prefix: string): Promise<number> {
  const like = `${prefix}:%`;
  const [recent] = await tx.$queryRaw<{ used: number }[]>`
    SELECT count(DISTINCT dedupe_key)::int AS used FROM (
      SELECT dedupe_key FROM notifications
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE ${like} AND created_at > now() - interval '1 hour'
      UNION ALL SELECT dedupe_key FROM notification_email_queue
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE ${like} AND created_at > now() - interval '1 hour'
      UNION ALL SELECT dedupe_key FROM notification_push_queue
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE ${like} AND created_at > now() - interval '1 hour') sent`;
  return recent?.used ?? 0;
}

/**
 * Tells the owners, the admins and the member who has the chat, each only when they may see it (agent visibility, channel access and
 * custom role). Opens the chat. A chat in Spam or a blocked contact alerts nobody. A repeated call for the same key adds nothing.
 */
async function alertChatTeam(tx: TenantTransaction, input: { accountId: string; conversationId: string; contactId: string; prefix: string; id: string;
  title: string; body: string }): Promise<void> {
  const { accountId, conversationId, contactId, prefix, id, title, body } = input;
  const rows = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT m.user_id::text AS user_id FROM conversations c
    JOIN contacts p ON p.account_id=c.account_id AND p.id=c.contact_id AND p.blocked_at IS NULL
    JOIN account_memberships m ON m.account_id=c.account_id AND (m.role IN ('owner','admin') OR m.user_id=c.assigned_agent_id)
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.spam_at IS NULL
      AND ${Prisma.raw(conversationVisibleSql('c', 'm.user_id', 'm.role'))}
    ORDER BY (m.role NOT IN ('owner','admin')), m.user_id LIMIT ${MAX_NOTIFICATION_RECIPIENTS}`;
  const userIds = rows.map((row) => row.user_id);
  if (!userIds.length || (await alertsLastHour(tx, accountId, userIds, prefix)) >= FORM_ALERT_HOURLY_CAP) return;
  await createNotification(tx, { accountId, userIds, event: 'automation_notice', title, body, link: conversationLink(conversationId),
    dedupeKey: `${prefix}:${id}`, conversationId, contactId });
}

/** Database work under a savepoint that never throws: an alert must not lose or repeat the customer's answer. */
export async function guarded(tx: TenantTransaction, accountId: string, work: () => Promise<void>): Promise<void> {
  await tx.$executeRaw`SAVEPOINT form_alert`;
  try {
    await work();
    await tx.$executeRaw`RELEASE SAVEPOINT form_alert`;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT form_alert`;
    console.error('[forms] alert not stored', { accountId, category: error instanceof Error ? error.name : 'Error' });
  }
}

/** A WhatsApp form came back: called once, in the transaction that stores the message and its answers (whatsapp/ingest.ts). */
export async function notifyFormAnswerTx(tx: TenantTransaction,
  input: { accountId: string; conversationId: string; contactId: string; metaMessageId: string }): Promise<void> {
  if (!formAlertsEnabled()) return;
  const { accountId } = input;
  await guarded(tx, accountId, async () => {
    // The date calendar of a flow step is the app's own form: it is never announced.
    const [row] = await tx.$queryRaw<(AlertRow & { id: string; name: string; response: FormAnswers })[]>`
      SELECT r.id::text AS id, f.name, f.definition, f.alert_on, f.alert_rating_field, f.alert_rating_max, r.response
      FROM whatsapp_form_responses r JOIN whatsapp_forms f ON f.account_id=r.account_id AND f.id=r.form_id
      WHERE r.account_id=${accountId}::uuid AND r.message_id=${input.metaMessageId} AND f.system_kind IS NULL`;
    const kind = row && formAlertKind(row, row.response);
    if (!kind) return;
    const t = getT('FormAlerts.notice');
    await alertChatTeam(tx, { ...input, prefix: kind === 'low' ? 'wa-form-low' : 'wa-form', id: row.id,
      title: kind === 'low' ? t('lowTitle', { form: row.name }) : getT('WebForms.notice')('title', { form: row.name }), body: t('chatBody') });
  });
}

/** A buyer rated an order: called in the transaction that stores the stars. One alert per review, also when the buyer taps again. */
export async function notifyLowReviewTx(tx: TenantTransaction,
  input: { accountId: string; conversationId: string; contactId: string; reviewId: string; rating: number }): Promise<void> {
  if (!formAlertsEnabled()) return;
  const { accountId, reviewId, rating } = input;
  await guarded(tx, accountId, async () => {
    const low = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM commerce_settings WHERE account_id=${accountId}::uuid AND low_review_alert_max >= ${rating}`;
    if (!low.length) return;
    const t = getT('FormAlerts.notice');
    await alertChatTeam(tx, { ...input, prefix: 'review-low', id: reviewId, title: t('reviewTitle'), body: t('reviewBody') });
  });
}

// ---------------------------------------------------------------- settings of one form

export type AlertFormKind = 'whatsapp' | 'web';
export interface FormAlertSettings { on: boolean; ratingField: string | null; ratingMax: number | null; fields: { id: string; label: string }[] }

const TABLE = { whatsapp: Prisma.raw('whatsapp_forms'), web: Prisma.raw('web_forms') } as const;
/** The app's own forms are not listed, so they have no settings either. */
const LISTED = { whatsapp: Prisma.raw('AND system_kind IS NULL'), web: Prisma.empty } as const;

const settingsOf = (row: AlertRow): FormAlertSettings => {
  const fields = ratingFields(normaliseFormDefinition(row.definition)).map((f) => ({ id: f.id, label: f.label || f.id }));
  // A question that was removed or changed since can not be rated: shown as not chosen.
  const known = fields.some((f) => f.id === row.alert_rating_field);
  return { on: row.alert_on, ratingField: known ? row.alert_rating_field : null, ratingMax: known ? row.alert_rating_max : null, fields };
};

async function alertRow(tx: TenantTransaction, accountId: string, kind: AlertFormKind, id: string): Promise<AlertRow | null> {
  const [row] = await tx.$queryRaw<AlertRow[]>(Prisma.sql`SELECT alert_on, alert_rating_field, alert_rating_max, definition
    FROM ${TABLE[kind]} WHERE account_id=${accountId}::uuid AND id=${id}::uuid ${LISTED[kind]}`);
  return row ?? null;
}

/** Null when the workspace has no such form. */
export async function getFormAlerts(ctx: TenantContext, kind: AlertFormKind, id: string): Promise<FormAlertSettings | null> {
  const row = await withTenant(ctx, (tx) => alertRow(tx, ctx.accountId, kind, id));
  return row && settingsOf(row);
}

/** Saves them (admins; RLS checks it too), whatever the form's status: a published WhatsApp form is locked, its alerts are not. */
export async function saveFormAlerts(ctx: TenantContext, kind: AlertFormKind, id: string, body: unknown): Promise<FormAlertSettings | null | 'invalid'> {
  const { on, ratingField, ratingMax } = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof on !== 'boolean') return 'invalid';
  const none = ratingField === null && ratingMax === null;
  if (!none && (typeof ratingField !== 'string' || typeof ratingMax !== 'number' || !Number.isInteger(ratingMax) || ratingMax < 0 || ratingMax > RATING_MAX)) return 'invalid';
  return withTenant(ctx, async (tx) => {
    const row = await alertRow(tx, ctx.accountId, kind, id);
    if (!row) return null;
    if (!none && !ratingFields(normaliseFormDefinition(row.definition)).some((f) => f.id === ratingField)) return 'invalid';
    const saved = await tx.$executeRaw(Prisma.sql`UPDATE ${TABLE[kind]} SET alert_on=${on}, alert_rating_field=${ratingField as string | null},
      alert_rating_max=${ratingMax as number | null}::smallint WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid ${LISTED[kind]}`);
    if (!saved) return null;
    return settingsOf({ ...row, alert_on: on, alert_rating_field: ratingField as string | null, alert_rating_max: ratingMax as number | null });
  });
}
