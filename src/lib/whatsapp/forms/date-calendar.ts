/**
 * The date calendar (V1 P3 row 11): a one-question "Pick a date" WhatsApp form that an Ask question
 * step with the Date answer opens when the customer taps "Pick a date". The app makes it, one per
 * number (a form's Meta Flow lives in its number's WABA), marked whatsapp_forms.system_kind =
 * 'date_picker' and unique per (account, number, kind).
 *
 * Status for the editor: none (not set up), pending (waiting for Meta), ready (published), rejected
 * (Meta refused it, with the reason). Setup is safe to call twice: a second call returns the form
 * the first made, and retries the publish while it is not ready.
 *
 * Every query runs inside withTenant; the number must be the caller's own, so another workspace's
 * number is a plain 404. Nothing here logs a form token or customer content.
 */

import { hasMinRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { FormServiceError, isFormId, publishFormRow } from './service';
import type { FormDefinition } from './types';

const t = getT('Api');
const tDate = getT('Flows.builder.form.dateAnswer');

export const DATE_PICKER_KIND = 'date_picker';
/** The calendar's one field: its answer is the picked day, YYYY-MM-DD. */
export const DATE_PICKER_FIELD = 'date';

export type DateCalendarStatus = 'none' | 'pending' | 'ready' | 'rejected';

export interface DateCalendar {
  status: DateCalendarStatus;
  /** Meta's reason when rejected, else null. Meta's own words carry no token. */
  reason: string | null;
  form_id: string | null;
}

type CalendarRow = { id: string; status: string; validation_errors: unknown };

/** The form the app publishes: one screen, one required date field. */
export function dateCalendarDefinition(): FormDefinition {
  return {
    version: 1,
    screens: [{
      id: 'PICK_DATE',
      title: tDate('calendarFormTitle'),
      fields: [{ id: DATE_PICKER_FIELD, type: 'date', label: tDate('calendarFormLabel'), required: true }],
      button_label: tDate('calendarFormButton'),
    }],
  };
}

function rejectionReason(row: CalendarRow): string {
  const errors = Array.isArray(row.validation_errors) ? row.validation_errors as Array<{ message?: unknown; error?: unknown }> : [];
  const first = errors.find((e) => typeof e?.message === 'string' || typeof e?.error === 'string');
  const text = first ? String(first.message ?? first.error) : row.status;
  return text.slice(0, 300);
}

/** The editor's status of a calendar form row (or none). */
export function calendarStatusOf(row: CalendarRow | null): DateCalendar {
  if (!row) return { status: 'none', reason: null, form_id: null };
  if (row.status === 'published' || row.status === 'throttled') return { status: 'ready', reason: null, form_id: row.id };
  if (row.status === 'error' || row.status === 'blocked' || row.status === 'deprecated') {
    return { status: 'rejected', reason: rejectionReason(row), form_id: row.id };
  }
  return { status: 'pending', reason: null, form_id: row.id };
}

const notFound = () => new FormServiceError(404, t('forms.notFound'));

/** The caller's own number, or a 404: another workspace's number id is never found. */
async function ownNumber(tx: TenantTransaction, ctx: TenantContext, numberId: string) {
  if (!isFormId(numberId)) throw notFound();
  const number = await tx.whatsapp_config.findFirst({ where: { account_id: ctx.accountId, id: numberId }, select: { id: true, waba_id: true } });
  if (!number) throw notFound();
  return number;
}

function calendarRow(tx: TenantTransaction, accountId: string, numberId: string): Promise<CalendarRow | null> {
  return tx.whatsapp_forms.findFirst({
    where: { account_id: accountId, whatsapp_config_id: numberId, system_kind: DATE_PICKER_KIND },
    select: { id: true, status: true, validation_errors: true },
  });
}

/** GET: the calendar's status on one of the caller's numbers. */
export async function getDateCalendar(ctx: TenantContext, numberId: string): Promise<DateCalendar> {
  return withTenant(ctx, async (tx) => {
    await ownNumber(tx, ctx, numberId);
    return calendarStatusOf(await calendarRow(tx, ctx.accountId, numberId));
  });
}

/**
 * POST: makes the number's calendar form (once) and publishes it while it is not ready. Agents and
 * up; RLS (system_write) limits an agent's writes to system forms. A Meta refusal or failure is the
 * form service's error (409/422/502); the form stays and the next call retries.
 */
export async function setupDateCalendar(ctx: TenantContext, numberId: string): Promise<DateCalendar> {
  if (!ctx.userId || !ctx.role || !hasMinRole(ctx.role, 'agent')) throw new FormServiceError(403, t('forms.adminOnly'));
  const current = await withTenant(ctx, async (tx) => {
    const number = await ownNumber(tx, ctx, numberId);
    // Made once: a call that loses a race inserts nothing (ON CONFLICT) and reads the winner's row.
    return (await calendarRow(tx, ctx.accountId, number.id))
      ?? (await createRow(tx, ctx, number))
      ?? (await calendarRow(tx, ctx.accountId, number.id));
  });
  if (!current) throw notFound();
  if (calendarStatusOf(current).status === 'ready') return calendarStatusOf(current);
  try {
    await publishFormRow(ctx, current.id);
  } catch (err) {
    // Meta's validation errors are stored on the row: the status says rejected, with the reason.
    if (!(err instanceof FormServiceError && err.status === 422)) throw err;
  }
  return withTenant(ctx, async (tx) => calendarStatusOf(await calendarRow(tx, ctx.accountId, numberId)));
}

async function createRow(tx: TenantTransaction, ctx: TenantContext, number: { id: string; waba_id: string | null }): Promise<CalendarRow | null> {
  // Unique per workspace (forms are unique by name); the number keeps it apart from another number's.
  const name = `${tDate('calendarFormName')} ${number.id.slice(0, 8)}`;
  const wabaId = number.waba_id && number.waba_id.length <= 64 ? number.waba_id : null;
  const rows = await tx.$queryRaw<CalendarRow[]>`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,
      whatsapp_config_id,waba_id,system_kind)
    VALUES(${ctx.accountId}::uuid,${ctx.userId!}::uuid,${name},'APPOINTMENT_BOOKING',${JSON.stringify(dateCalendarDefinition())}::jsonb,
      ${number.id}::uuid,${wabaId},${DATE_PICKER_KIND})
    ON CONFLICT DO NOTHING
    RETURNING id::text AS id,status,validation_errors`;
  return rows[0] ?? null;
}

/**
 * The engine's read (worker role): the ready calendar form of the conversation's number (the
 * workspace default for a legacy conversation with no number), or null. Scoped to the run's own
 * account: another workspace's form is never returned.
 */
export async function readyCalendarForm(accountId: string, conversationId: string): Promise<string | null> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT f.id::text AS id FROM whatsapp_forms f
      JOIN conversations c ON c.account_id=f.account_id AND c.id=${conversationId}::uuid
      WHERE f.account_id=${accountId}::uuid AND f.system_kind=${DATE_PICKER_KIND} AND f.status IN ('published','throttled')
        AND f.whatsapp_config_id = COALESCE(c.whatsapp_config_id,
          (SELECT w.id FROM whatsapp_config w WHERE w.account_id=${accountId}::uuid AND w.is_default ORDER BY w.created_at LIMIT 1))
      LIMIT 1`;
    return rows[0]?.id ?? null;
  }, getWorkerPrisma());
}
