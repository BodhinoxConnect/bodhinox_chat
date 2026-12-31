// v2.4-f: web forms, the staff side. Every query runs in withTenant with the member's own context, so RLS
// scopes it to the workspace (members read, admins write). Drafts are read only: the public routes write them
// as the worker role. The draft token hash is never selected (the app role cannot read that column).
import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { appOrigin } from '@/lib/broadcasts/tracking';
import type { TenantContext } from '@/lib/data/types';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { emptyFormDefinition, normaliseFormDefinition, validateFormDefinition } from '@/lib/whatsapp/forms/definition';
import type { FormDefinition, FormValidationError } from '@/lib/whatsapp/forms/types';
import { isMediaId, lockLibraryMedia } from '@/lib/inbox/media-library';
import { EMAIL_TOOL_FIELD_ID, emailToolsEnabled } from '@/lib/integrations/email-tools/config';
import { offeredFile } from './after-file';
import { AFTER_SUBMIT_TYPES, afterSubmitUrl, type AfterSubmit, type AfterSubmitType } from './after-submit';
import { ANSWER_RETENTION_DAYS, MAX_FORMS_PER_WORKSPACE } from './config';

export const WEB_FORM_STATUSES = ['draft', 'live', 'closed'] as const;
export type WebFormStatus = (typeof WEB_FORM_STATUSES)[number];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const DRAFTS_PAGE_SIZE = 50;

export class WebFormError extends Error {
  constructor(readonly code: string, readonly status: number, readonly errors?: FormValidationError[]) {
    super(code);
    this.name = 'WebFormError';
  }
}

/** Code-only JSON; a definition error also carries the field paths and messages the builder shows. */
export function webFormErrorResponse(error: unknown): NextResponse {
  if (error instanceof WebFormError) {
    return NextResponse.json(error.errors ? { code: error.code, errors: error.errors } : { code: error.code }, { status: error.status });
  }
  return toErrorResponse(error);
}

export interface WebForm {
  id: string;
  public_key: string;
  name: string;
  definition: FormDefinition;
  status: WebFormStatus;
  reminder_enabled: boolean;
  reminder_after_minutes: number;
  reminder_text: string | null;
  created_at: Date;
  updated_at: Date;
  /** v2.4-g, only while EMAIL_TOOLS_ENABLED is on: the 'email' and 'opt_in' fields whose answers go to Mailchimp. */
  email_tool_email_field?: string | null;
  email_tool_consent_field?: string | null;
  /** Backlog 189: what the visitor gets after sending. */
  after_submit: AfterSubmit;
}
export interface WebFormSummary extends Omit<WebForm, 'definition' | 'after_submit' | 'email_tool_email_field' | 'email_tool_consent_field'> { finished_count: number; open_count: number }

export interface WebFormDraftRow {
  id: string;
  contact_id: string | null;
  contact_name: string | null;
  step: number;
  status: 'open' | 'finished';
  reminder_status: string | null;
  reminder_reason: string | null;
  answers: Record<string, unknown>;
  /** Form field ids whose answer differs from the contact's own value (the contact was not changed). */
  conflict_fields: string[];
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

export const webFormUrl = (publicKey: string) => `${appOrigin()}/f/${publicKey}`;

function publicKey(): string {
  const bytes = randomBytes(12);
  return Array.from(bytes, (b) => KEY_CHARS[b % KEY_CHARS.length]).join('');
}

function checkedDefinition(input: unknown): FormDefinition {
  const result = validateFormDefinition(normaliseFormDefinition(input));
  if (!result.ok) throw new WebFormError('invalid_definition', 422, result.errors);
  return result.definition;
}

function checkedName(input: unknown): string {
  const name = typeof input === 'string' ? input.trim() : '';
  if (name.length < 1 || name.length > 120) throw new WebFormError('invalid_name', 400);
  return name;
}

type FormRow = Omit<WebForm, 'definition' | 'after_submit'> & {
  definition: unknown; after_submit: string; after_submit_url: string | null; after_submit_media_id: string | null;
};

async function toForm(tx: TenantTransaction, accountId: string, { after_submit: type, after_submit_url: url, after_submit_media_id: mediaId, ...row }: FormRow): Promise<WebForm> {
  const after: AfterSubmit = type === 'url' && url ? { type, url }
    : type === 'file' ? { type, media_id: mediaId, filename: (await offeredFile(tx, accountId, mediaId))?.filename ?? null }
      : { type: 'message' };
  return { ...row, definition: normaliseFormDefinition(row.definition), after_submit: after };
}

const FORM_COLUMNS = {
  id: true, public_key: true, name: true, definition: true, status: true, reminder_enabled: true,
  reminder_after_minutes: true, reminder_text: true, created_at: true, updated_at: true,
  after_submit: true, after_submit_url: true, after_submit_media_id: true,
} as const;
/** v2.4-g: the email tool fields join the form only while the switch is on (the answer is unchanged while it is off). */
const formColumns = () => (emailToolsEnabled() ? { ...FORM_COLUMNS, email_tool_email_field: true, email_tool_consent_field: true } as const : FORM_COLUMNS);

export async function listWebForms(ctx: TenantContext): Promise<WebFormSummary[]> {
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<(Omit<WebFormSummary, 'status'> & { status: WebFormStatus })[]>`
      SELECT f.id::text AS id, f.public_key, f.name, f.status, f.reminder_enabled, f.reminder_after_minutes, f.reminder_text,
        f.created_at, f.updated_at,
        (SELECT count(*)::int FROM web_form_drafts d WHERE d.account_id=f.account_id AND d.form_id=f.id AND d.status='finished') AS finished_count,
        (SELECT count(*)::int FROM web_form_drafts d WHERE d.account_id=f.account_id AND d.form_id=f.id AND d.status='open') AS open_count
      FROM web_forms f WHERE f.account_id=${ctx.accountId}::uuid ORDER BY f.created_at DESC, f.id DESC`;
    return rows;
  });
}

export async function createWebForm(ctx: TenantContext, input: { name: unknown; definition?: unknown }): Promise<WebForm> {
  const name = checkedName(input.name);
  const definition = input.definition === undefined || input.definition === null
    ? emptyFormDefinition({
      title: getT('WebForms.defaults')('screenTitle'), field: getT('WebForms.defaults')('fieldLabel'), button: getT('WebForms.defaults')('buttonLabel'),
    })
    : checkedDefinition(input.definition);
  return withTenant(ctx, async (tx) => {
    // One creator at a time per workspace, so two requests cannot both pass the cap.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`web_forms:create:${ctx.accountId}`},0))`;
    const count = await tx.web_forms.count({ where: { account_id: ctx.accountId } });
    if (count >= MAX_FORMS_PER_WORKSPACE) throw new WebFormError('limit', 409);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO web_forms(account_id, public_key, name, definition, created_by)
        VALUES(${ctx.accountId}::uuid, ${publicKey()}, ${name}, ${JSON.stringify(definition)}::jsonb, ${ctx.userId ?? null}::uuid)
        ON CONFLICT (public_key) DO NOTHING RETURNING id::text AS id`;
      if (row) {
        const created = await tx.web_forms.findFirst({ where: { account_id: ctx.accountId, id: row.id }, select: formColumns() });
        return toForm(tx, ctx.accountId, created as FormRow);
      }
    }
    throw new Error('Could not allocate a web form key');
  });
}

export async function getWebForm(ctx: TenantContext, id: string): Promise<WebForm | null> {
  if (!UUID.test(id)) return null;
  return withTenant(ctx, async (tx) => {
    const row = await tx.web_forms.findFirst({ where: { account_id: ctx.accountId, id }, select: formColumns() });
    return row ? toForm(tx, ctx.accountId, row as FormRow) : null;
  });
}

export interface WebFormPatch {
  name?: unknown;
  definition?: unknown;
  status?: unknown;
  reminder_enabled?: unknown;
  reminder_after_minutes?: unknown;
  reminder_text?: unknown;
  email_tool_email_field?: unknown;
  email_tool_consent_field?: unknown;
  /** { type: 'message' } | { type: 'url', url } | { type: 'file', media_id }; left out = kept. */
  after_submit?: unknown;
}

/** The three columns of an `after_submit` value; a wrong address or file has its own code, so the editor can say which. */
function afterSubmitColumns(input: unknown) {
  const { type, url, media_id } = (input && typeof input === 'object' ? input : {}) as { type?: unknown; url?: unknown; media_id?: unknown };
  if (!AFTER_SUBMIT_TYPES.includes(type as AfterSubmitType)) throw new WebFormError('invalid', 400);
  const address = type === 'url' ? afterSubmitUrl(url) : null;
  if (type === 'url' && !address) throw new WebFormError('after_submit_url', 422);
  if (type === 'file' && !isMediaId(media_id)) throw new WebFormError('after_submit_file', 422);
  return { after_submit: type, after_submit_url: address, after_submit_media_id: type === 'file' ? (media_id as string).toLowerCase() : null };
}

/** Parse a PATCH body; anything malformed is a 400 with a code, a bad definition a 422 with its errors. */
export function parseWebFormPatch(body: unknown): Record<string, unknown> {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body as WebFormPatch : null;
  if (!input) throw new WebFormError('invalid', 400);
  const data: Record<string, unknown> = {};
  if (input.name !== undefined) data.name = checkedName(input.name);
  if (input.definition !== undefined) data.definition = checkedDefinition(input.definition);
  if (input.status !== undefined) {
    if (!WEB_FORM_STATUSES.includes(input.status as WebFormStatus)) throw new WebFormError('invalid_status', 400);
    data.status = input.status;
  }
  if (input.reminder_enabled !== undefined) {
    if (typeof input.reminder_enabled !== 'boolean') throw new WebFormError('invalid_reminder', 400);
    data.reminder_enabled = input.reminder_enabled;
  }
  if (input.reminder_after_minutes !== undefined) {
    const minutes = input.reminder_after_minutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 15 || minutes > 1440) throw new WebFormError('invalid_reminder', 400);
    data.reminder_after_minutes = minutes;
  }
  if (input.reminder_text !== undefined) {
    const text = input.reminder_text === null ? null : typeof input.reminder_text === 'string' ? input.reminder_text.trim() : undefined;
    if (text === undefined || (text !== null && text.length > 500)) throw new WebFormError('invalid_reminder', 400);
    data.reminder_text = text === '' ? null : text;
  }
  if (input.after_submit !== undefined) Object.assign(data, afterSubmitColumns(input.after_submit));
  // v2.4-g: ignored while the switch is off, as any unknown key is.
  if (emailToolsEnabled()) {
    for (const key of ['email_tool_email_field', 'email_tool_consent_field'] as const) {
      const value = input[key];
      if (value === undefined) continue;
      if (value !== null && (typeof value !== 'string' || !EMAIL_TOOL_FIELD_ID.test(value))) throw new WebFormError('invalid', 400);
      data[key] = value;
    }
  }
  return data;
}

/**
 * v2.4-g: the email tool fields against the form's definition. A field set in this change must be an 'email' (or 'opt_in') field of it;
 * a stored one the new definition no longer has with that type is cleared.
 */
export function emailToolFieldsFor(definition: FormDefinition, data: Record<string, unknown>,
  current: { email_tool_email_field: string | null; email_tool_consent_field: string | null }): Record<string, string | null> {
  const fields = definition.screens.flatMap((s) => s.fields);
  const typeOf = (id: unknown) => fields.find((f) => f.id === id)?.type;
  const out: Record<string, string | null> = {};
  for (const [key, type] of [['email_tool_email_field', 'email'], ['email_tool_consent_field', 'opt_in']] as const) {
    if (data[key] !== undefined) {
      if (data[key] !== null && typeOf(data[key]) !== type) throw new WebFormError('invalid', 400);
      out[key] = data[key] as string | null;
    } else if (current[key] !== null && typeOf(current[key]) !== type) {
      out[key] = null;
    }
  }
  return out;
}

export async function updateWebForm(ctx: TenantContext, id: string, body: unknown): Promise<WebForm | null> {
  if (!UUID.test(id)) return null;
  const data = parseWebFormPatch(body);
  return withTenant(ctx, async (tx) => {
    const current = await tx.web_forms.findFirst({ where: { account_id: ctx.accountId, id }, select: {
      reminder_enabled: true, reminder_text: true, definition: true, email_tool_email_field: true, email_tool_consent_field: true, after_submit_media_id: true,
    } });
    if (!current) return null;
    // A new file must be in this workspace's library. The form's own file may be gone from it: other changes still save.
    const mediaId = data.after_submit_media_id as string | null | undefined;
    if (mediaId && mediaId !== current.after_submit_media_id && !(await lockLibraryMedia(tx, ctx.accountId, [mediaId], ctx)).length)
      throw new WebFormError('after_submit_file', 422);
    if (data.email_tool_email_field !== undefined || data.email_tool_consent_field !== undefined
      || (data.definition !== undefined && (current.email_tool_email_field || current.email_tool_consent_field))) {
      const definition = (data.definition ?? normaliseFormDefinition(current.definition)) as FormDefinition;
      Object.assign(data, emailToolFieldsFor(definition, data, current));
    }
    const enabled = (data.reminder_enabled ?? current.reminder_enabled) as boolean;
    const text = (data.reminder_text !== undefined ? data.reminder_text : current.reminder_text) as string | null;
    if (enabled && !text) throw new WebFormError('reminder_text', 422);
    if (data.definition !== undefined) data.definition = JSON.parse(JSON.stringify(data.definition));
    await tx.web_forms.updateMany({ where: { account_id: ctx.accountId, id }, data });
    const row = await tx.web_forms.findFirst({ where: { account_id: ctx.accountId, id }, select: formColumns() });
    return row ? toForm(tx, ctx.accountId, row as FormRow) : null;
  });
}

export async function deleteWebForm(ctx: TenantContext, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const { count } = await withTenant(ctx, (tx) => tx.web_forms.deleteMany({ where: { account_id: ctx.accountId, id } }));
  return count > 0;
}

export interface WebFormSettings { answer_retention_days: number }

export async function getWebFormSettings(ctx: TenantContext): Promise<WebFormSettings> {
  const [row] = await withTenant(ctx, (tx) => tx.$queryRaw<WebFormSettings[]>`
    SELECT web_form_answer_retention_days AS answer_retention_days FROM accounts WHERE id=${ctx.accountId}::uuid`);
  if (!row) throw new Error('Workspace not found');
  return row;
}

/** Audited as settings.web_forms with field names only (admins; RLS enforces the same rule). */
export async function updateWebFormSettings(ctx: TenantContext, body: unknown): Promise<WebFormSettings> {
  const days = body && typeof body === 'object' ? (body as { answer_retention_days?: unknown }).answer_retention_days : undefined;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < ANSWER_RETENTION_DAYS.min || days > ANSWER_RETENTION_DAYS.max) {
    throw new WebFormError('invalid_retention', 400);
  }
  return withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<WebFormSettings[]>`UPDATE accounts SET web_form_answer_retention_days=${days}, updated_at=now()
      WHERE id=${ctx.accountId}::uuid RETURNING web_form_answer_retention_days AS answer_retention_days`;
    if (!row) throw new Error('Web form settings not updated');
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId ?? null}::uuid,'settings.web_forms',${ctx.accountId},${JSON.stringify({ retention_changed: true })}::jsonb)`;
    return row;
  });
}

/** One page of a form's drafts, newest first; `cursor` is the last row's id. */
export async function listWebFormDrafts(ctx: TenantContext, formId: string,
  options: { status?: 'open' | 'finished'; cursor?: string | null } = {}): Promise<{ drafts: WebFormDraftRow[]; next: string | null } | null> {
  if (!UUID.test(formId) || (options.cursor && !UUID.test(options.cursor))) return null;
  return withTenant(ctx, async (tx) => {
    const form = await tx.web_forms.findFirst({ where: { account_id: ctx.accountId, id: formId }, select: { id: true } });
    if (!form) return null;
    const status = options.status ?? null;
    const cursor = options.cursor ?? null;
    const rows = await tx.$queryRaw<WebFormDraftRow[]>`
      SELECT d.id::text AS id, d.contact_id::text AS contact_id, c.name AS contact_name, d.step, d.status,
        d.reminder_status, d.reminder_reason, d.answers, d.conflict_fields, d.created_at, d.updated_at, d.finished_at
      FROM web_form_drafts d LEFT JOIN contacts c ON c.account_id=d.account_id AND c.id=d.contact_id
      WHERE d.account_id=${ctx.accountId}::uuid AND d.form_id=${formId}::uuid
        AND (${status}::text IS NULL OR d.status=${status}::text)
        AND (${cursor}::uuid IS NULL OR (d.created_at, d.id) < (SELECT created_at, id FROM web_form_drafts
          WHERE account_id=${ctx.accountId}::uuid AND id=${cursor}::uuid))
      ORDER BY d.created_at DESC, d.id DESC LIMIT ${DRAFTS_PAGE_SIZE + 1}`;
    const drafts = rows.slice(0, DRAFTS_PAGE_SIZE);
    return { drafts, next: rows.length > DRAFTS_PAGE_SIZE ? drafts[drafts.length - 1].id : null };
  });
}
