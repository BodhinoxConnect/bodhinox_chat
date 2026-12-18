// v2.4-f: web forms, the public side. Anonymous visitors: worker client, owner role, under withTenant (FORCE RLS),
// with the suspension check first (a suspended workspace reads as a plain 404).
//
// A draft is reached in one of two ways:
//   - token: an anonymous visitor's 32-byte token (only sha256 is stored); missing, finished or expired = start again.
//     Anonymous answers stay on the draft: they never create or update a contact and never grant opt-in.
//   - ref:   a signed personal link a flow button sent inside a conversation (ref.ts). It names the contact and that
//     conversation; the contact has one open draft per form. Only such a draft can get the one finish reminder,
//     queued with the draft in the same transaction. Finishing it applies the form's save_to fields to the contact.
// Logs carry ids and codes only: never the key, token, ref or answers.
import { createAdminClient } from '@/lib/data/admin';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { normaliseFormDefinition } from '@/lib/whatsapp/forms/definition';
import { applyFormSaveTo, type FormAnswers } from '@/lib/whatsapp/forms/responses';
import type { FormDefinition } from '@/lib/whatsapp/forms/types';
import { validateAllAnswers, validateStepAnswers, type AnswerError } from './answers';
import {
  DRAFT_TTL_MS, MAX_ANSWERS_BYTES, NEW_DRAFTS_PER_FORM_PER_DAY, PUBLIC_KEY, WEB_FORM_REMINDER_JOB, webFormReminderKey, webFormsEnabled,
} from './config';
import { DRAFT_TOKEN, draftToken, draftTokenHash, verifyFormRef } from './ref';

export class PublicFormError extends Error {
  constructor(readonly code: string, readonly status: number, readonly errors?: AnswerError[]) {
    super(code);
    this.name = 'PublicFormError';
  }
}

export interface LiveFormRef { accountId: string; formId: string }
export interface LiveForm extends LiveFormRef {
  name: string;
  definition: FormDefinition;
  reminderEnabled: boolean;
  reminderAfterMinutes: number;
}

/** Tenant work for an anonymous caller: worker client, owner role, and the suspension check first. */
export function inPublicFormTenant<T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await requireSendingAllowed(tx, accountId);
    return work(tx);
  }, getWorkerPrisma());
}

/** A live form by its public key (SECURITY DEFINER lookup), or null. */
export async function resolveLiveForm(key: string): Promise<LiveFormRef | null> {
  if (typeof key !== 'string' || !PUBLIC_KEY.test(key)) return null;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string; form_id: string }[]>`
    SELECT account_id::text, form_id::text FROM resolve_web_form(${key})`;
  return hit ? { accountId: hit.account_id, formId: hit.form_id } : null;
}

/** The live form inside the tenant transaction (status checked again), or null. */
export async function loadLiveForm(tx: TenantTransaction, ref: LiveFormRef): Promise<LiveForm | null> {
  const [row] = await tx.$queryRaw<{ name: string; definition: unknown; reminder_enabled: boolean; reminder_after_minutes: number }[]>`
    SELECT name, definition, reminder_enabled, reminder_after_minutes FROM web_forms
    WHERE account_id=${ref.accountId}::uuid AND id=${ref.formId}::uuid AND status='live'`;
  if (!row) return null;
  return {
    ...ref, name: row.name, definition: normaliseFormDefinition(row.definition),
    reminderEnabled: row.reminder_enabled, reminderAfterMinutes: row.reminder_after_minutes,
  };
}

export interface DraftCredential { token?: unknown; ref?: unknown }
export interface OpenedDraft { token?: string; step: number; answers: FormAnswers; finished: false; created: boolean }

interface DraftRow { id: string; step: number; answers: FormAnswers; status: 'open' | 'finished'; expires_at: Date; contact_id: string | null }

const expired = (row: { expires_at: Date }, now: Date) => new Date(row.expires_at).getTime() <= now.getTime();

/** The linked contact a valid ref names, when the contact and its conversation are this workspace's. */
async function linkedContact(tx: TenantTransaction, form: LiveForm, ref: unknown, now: Date) {
  const hit = ref === undefined || ref === null ? null : verifyFormRef(ref, form.formId, now);
  if (!hit) return null;
  const [ok] = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM conversations v WHERE v.account_id=${form.accountId}::uuid AND v.id=${hit.conversationId}::uuid
      AND v.contact_id=${hit.contactId}::uuid) AS ok`;
  return ok?.ok ? hit : null;
}

async function underDailyCap(tx: TenantTransaction, form: LiveForm, now: Date): Promise<void> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM web_form_drafts
    WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid AND created_at > ${now}::timestamptz - interval '1 day'`;
  if ((row?.n ?? 0) >= NEW_DRAFTS_PER_FORM_PER_DAY) throw new PublicFormError('too_many', 429);
}

/** Queue the one reminder with the draft, in the same transaction. */
async function queueReminderTx(tx: TenantTransaction, form: LiveForm, draftId: string, now: Date): Promise<void> {
  const runAt = new Date(now.getTime() + form.reminderAfterMinutes * 60_000);
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${WEB_FORM_REMINDER_JOB},${form.accountId}::uuid,${JSON.stringify({ draftId })}::jsonb,${webFormReminderKey(draftId)},${runAt})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * Open (or resume) a draft. A valid ref resumes the contact's open draft or starts one; a token resumes its draft
 * (null when it is gone, finished or expired: the client starts again); neither starts an anonymous draft and returns
 * its token once. `beforeAnonymous` runs before an anonymous draft is made (the durable per-IP limit).
 */
export async function openDraft(tx: TenantTransaction, form: LiveForm, credential: DraftCredential,
  options: { now?: Date; beforeAnonymous?: () => Promise<void> } = {}): Promise<OpenedDraft | null> {
  const now = options.now ?? new Date();
  const expiresAt = new Date(now.getTime() + DRAFT_TTL_MS);
  const linked = await linkedContact(tx, form, credential.ref, now);
  if (linked) {
    const find = () => tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND contact_id=${linked.contactId}::uuid AND status='open' FOR UPDATE`;
    let [existing] = await find();
    if (existing && expired(existing, now)) {
      await tx.$executeRaw`DELETE FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND id=${existing.id}::uuid`;
      existing = undefined as unknown as DraftRow;
    }
    if (existing) {
      // The newest link's conversation is the one a reminder may use.
      await tx.$executeRaw`UPDATE web_form_drafts SET conversation_id=${linked.conversationId}::uuid
        WHERE account_id=${form.accountId}::uuid AND id=${existing.id}::uuid AND conversation_id IS DISTINCT FROM ${linked.conversationId}::uuid`;
      return { step: existing.step, answers: existing.answers, finished: false, created: false };
    }
    await underDailyCap(tx, form, now);
    const reminder = form.reminderEnabled && webFormsEnabled();
    const [inserted] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO web_form_drafts(account_id, form_id, contact_id, conversation_id, expires_at, reminder_status)
      VALUES(${form.accountId}::uuid, ${form.formId}::uuid, ${linked.contactId}::uuid, ${linked.conversationId}::uuid, ${expiresAt},
        ${reminder ? 'queued' : null})
      ON CONFLICT (account_id, form_id, contact_id) WHERE status='open' AND contact_id IS NOT NULL DO NOTHING
      RETURNING id::text AS id`;
    if (!inserted) {
      // Opened at the same moment elsewhere: that draft is the one.
      const [other] = await find();
      if (!other) throw new PublicFormError('conflict', 409);
      return { step: other.step, answers: other.answers, finished: false, created: false };
    }
    if (reminder) await queueReminderTx(tx, form, inserted.id, now);
    return { step: 0, answers: {}, finished: false, created: true };
  }

  if (typeof credential.token === 'string') {
    if (!DRAFT_TOKEN.test(credential.token)) return null;
    const [row] = await tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND token_hash=${draftTokenHash(credential.token)}`;
    if (!row || row.status !== 'open' || expired(row, now)) return null;
    return { step: row.step, answers: row.answers, finished: false, created: false };
  }

  await options.beforeAnonymous?.();
  await underDailyCap(tx, form, now);
  const token = draftToken();
  await tx.$executeRaw`INSERT INTO web_form_drafts(account_id, form_id, token_hash, expires_at)
    VALUES(${form.accountId}::uuid, ${form.formId}::uuid, ${draftTokenHash(token)}, ${expiresAt})`;
  return { token, step: 0, answers: {}, finished: false, created: true };
}

export interface SavedStep {
  step: number;
  finished: boolean;
  /** Set when a linked draft was finished: the save_to fields to apply after the transaction commits. */
  saveTo: { contactId: string; definition: FormDefinition; answers: FormAnswers } | null;
}

/**
 * Save one screen's answers (0-based `screenIndex`). A screen after the furthest reached cannot be saved; `finish`
 * on the last screen checks every answer again and closes the draft. 410 draft_gone, 409 finished, 400 invalid.
 */
export async function saveStep(tx: TenantTransaction, form: LiveForm, credential: DraftCredential, screenIndex: unknown,
  raw: unknown, finish: boolean, now = new Date()): Promise<SavedStep> {
  let row: DraftRow | undefined;
  const linked = await linkedContact(tx, form, credential.ref, now);
  if (linked) {
    [row] = await tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND contact_id=${linked.contactId}::uuid AND status='open' FOR UPDATE`;
  } else if (typeof credential.token === 'string' && DRAFT_TOKEN.test(credential.token)) {
    [row] = await tx.$queryRaw<DraftRow[]>`SELECT id::text AS id, step, answers, status, expires_at, contact_id::text AS contact_id
      FROM web_form_drafts WHERE account_id=${form.accountId}::uuid AND form_id=${form.formId}::uuid
        AND token_hash=${draftTokenHash(credential.token)} FOR UPDATE`;
  }
  if (!row) throw new PublicFormError('draft_gone', 410);
  if (row.status === 'finished') throw new PublicFormError('finished', 409);
  if (expired(row, now)) throw new PublicFormError('draft_gone', 410);

  const screens = form.definition.screens;
  if (typeof screenIndex !== 'number' || !Number.isInteger(screenIndex) || screenIndex < 0 || screenIndex >= screens.length
    || screenIndex > row.step) {
    throw new PublicFormError('invalid', 400, [{ field: '', code: 'screen' }]);
  }
  const checked = validateStepAnswers(form.definition, screenIndex, raw);
  if (!checked.ok) throw new PublicFormError('invalid', 400, checked.errors);
  const answers: FormAnswers = { ...(row.answers ?? {}) };
  for (const field of screens[screenIndex].fields) delete answers[field.id];
  Object.assign(answers, checked.answers);
  if (Buffer.byteLength(JSON.stringify(answers)) > MAX_ANSWERS_BYTES) throw new PublicFormError('too_large', 413);
  const step = Math.min(Math.max(row.step, screenIndex + 1), 10);

  if (finish) {
    if (screenIndex !== screens.length - 1) throw new PublicFormError('invalid', 400, [{ field: '', code: 'screen' }]);
    const all = validateAllAnswers(form.definition, answers);
    if (!all.ok) throw new PublicFormError('invalid', 400, all.errors);
    await tx.$executeRaw`UPDATE web_form_drafts SET answers=${JSON.stringify(all.answers)}::jsonb, step=${step}, status='finished',
      finished_at=${now}, expires_at=${new Date(now.getTime() + DRAFT_TTL_MS)}
      WHERE account_id=${form.accountId}::uuid AND id=${row.id}::uuid`;
    return {
      step, finished: true,
      saveTo: row.contact_id ? { contactId: row.contact_id, definition: form.definition, answers: all.answers } : null,
    };
  }
  await tx.$executeRaw`UPDATE web_form_drafts SET answers=${JSON.stringify(answers)}::jsonb, step=${step},
    expires_at=${new Date(now.getTime() + DRAFT_TTL_MS)}
    WHERE account_id=${form.accountId}::uuid AND id=${row.id}::uuid`;
  return { step, finished: false, saveTo: null };
}

/** After a linked draft is finished: its save_to fields on the contact (idempotent writes; a failure is logged by id only). */
export async function applyFinishedSaveTo(accountId: string, saveTo: NonNullable<SavedStep['saveTo']>): Promise<void> {
  try {
    await applyFormSaveTo(createAdminClient({ accountId, role: 'owner' }), accountId, saveTo.contactId, saveTo.definition, saveTo.answers);
  } catch (error) {
    console.error('[web-forms] save_to failed', { accountId, error: error instanceof Error ? error.name : 'unknown' });
  }
}
